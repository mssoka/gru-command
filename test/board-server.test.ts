import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { BoardEngine, OLD_PAGE_DECISIONS_FIELD } from '../src/board/engine.js';
import { createBoardServer } from '../src/board/server.js';
import { LedgerApi } from '../src/ledger/api.js';
import { DECISION_NOTE_MAX_CHARS } from '../src/ledger/notification-decision.js';
import { PLAN_NOTE_MAX_CHARS } from '../src/ledger/plans.js';
import { LedgerDb } from '../src/ledger/db.js';
import { branchStatePayload } from '../src/dispatch/github-poll.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { TranscriptService } from '../src/transcripts/service.js';
import { loadConfig } from '../src/config.js';
import type { LogLevel } from '../src/logger.js';
import { DREAM_FAILED_KIND, dreamFailureIncidents } from '../src/lessons/dream.js';
import { ROLE_DEFINITIONS } from '../src/roles.js';
import { bindSupervisorNotificationDisposition } from '../src/supervision/notification-disposition.js';
import { Supervisor, type SupervisorRegistry } from '../src/supervision/supervisor.js';
import type { AgentEventEnvelope } from '../src/runtime/registry.js';
import type { RepoOverviewView } from '../src/repos/overview.js';
import type { DecisionRecord } from '../src/ledger/decision-memory.js';
import type { MailboxItem } from '../src/ledger/mailbox.js';
import { reconcileReportClosures } from '../src/dispatch/durable-reconcile.js';
import { markHistoricalDirectiveFixture } from './helpers/directive-native-fixture.js';
import { binningCloseoutRoute, CanceledRequestCloseout } from '../src/dispatch/canceled-request-closeout.js';
import { OwnerMergeFailed, OwnerMergeRefusal, type OwnerMergeResult } from '../src/dispatch/owner-merge.js';
import { AutoMergeUndoFailed, AutoMergeUndoRefusal, type AutoMergeUndoResult } from '../src/dispatch/auto-merge.js';
import { GhApiError } from '../src/dispatch/github-poll.js';
import { surfaceDirectiveRecovery } from '../src/dispatch/directive-progress.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo } from './helpers/fixture-repo.js';

/** The typed owner escalation both HTTP and legacy-adoption cases post (#570). */
function ownerMergeDecision() {
  return {
    question: 'Approve the external merge?',
    context: 'The merge needs an owner-controlled integration route.',
    recommendation: 'Approve it.',
    ifNothing: 'If you do nothing, nothing merges and the pull request stays open.',
    reservedClass: 'merge' as const,
    whyNotDelegable: 'All merges remain owner-performed.',
    options: [
      { id: 'approve', label: 'Approve', consequence: 'Gru prepares the merge.' },
      { id: 'keep', label: 'Keep it parked', consequence: 'Nothing changes.' },
    ],
    discussion: false as const,
  };
}

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-board-server-'));
  cleanupDirs.push(dir);
  return dir;
}

async function boot(
  token: string,
  overrides: Partial<{
    heartbeatMs: number;
    log: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
    repoOverview: () => RepoOverviewView | null;
    onNotificationDisposition: (
      id: string,
      detail: string,
      action?: 'close-stop',
    ) => { readonly ok: boolean; readonly rearmed?: boolean; readonly superseded?: boolean; readonly closed?: boolean; readonly reason?: string } | void;
    binningCloseout: (jobId: string, body: Record<string, unknown>) => { readonly status: number; readonly body: unknown } | null;
    undoAutoMerge: (notificationId: string) => Promise<AutoMergeUndoResult>;
    mergeOwnerPr: (jobId: string, sha: string) => Promise<OwnerMergeResult>;
  }> = {},
): Promise<{
  port: number;
  api: LedgerApi;
  bus: EventBus;
  board: ReturnType<typeof createBoardServer>;
  engine: BoardEngine;
  notifications: NotificationCenter;
  close: () => Promise<void>;
}> {
  const dir = tmpDir();
  // The instance dir IS the config dir (GRU_COMMAND_HOME points at it).
  const { writeFileSync } = await import('node:fs');
  // An EMPTY token means NO [auth] table at all — the loader's default is
  // token: '' (the not-configured state); an explicit empty string would
  // fail config validation.
  writeFileSync(
    join(dir, 'config.toml'),
    token === ''
      ? '[server]\nhost = "127.0.0.1"\nport = 0\n'
      : `[auth]\ntoken = "${token}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`,
    'utf-8',
  );
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  const { repoOverview, ...serverOverrides } = overrides;
  const engine = new BoardEngine({
    ledger: api,
    bus,
    ...(repoOverview !== undefined ? { repoOverview } : {}),
  });
  const notifications = new NotificationCenter({ ledger: api, bus });
  const board = createBoardServer({
    config: cfg,
    engine,
    ledger: api,
    transcripts: new TranscriptService(join(dir, 'sessions'), { ledger: api }),
    bus,
    notifications,
    pushDebounceMs: 10,
    ...serverOverrides,
  });
  const http: HttpServer = createServer((req, res) => {
    if (board.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  board.attach(http);
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  const port = (http.address() as AddressInfo).port;
  return {
    port,
    api,
    bus,
    board,
    engine,
    notifications,
    async close() {
      await board.dispose();
      await new Promise<void>((resolveClose) => {
        http.closeAllConnections();
        http.close(() => resolveClose());
      });
      db.close();
    },
  };
}

class BoardClient {
  readonly frames: { type: string; message?: string; [key: string]: unknown }[] = [];
  readonly closed: Promise<number>;
  private readonly socket: WebSocket;

  constructor(port: number, path: string = '/board/ws') {
    this.socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    this.closed = new Promise((resolveClose) => {
      this.socket.on('close', (code: number) => resolveClose(code));
      this.socket.on('error', () => resolveClose(-1));
    });
    this.socket.on('message', (data: RawData) => {
      this.frames.push(JSON.parse(String(data)) as { type: string; message?: string });
    });
  }

  async open(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      this.socket.once('open', () => resolveOpen());
      this.socket.once('error', rejectOpen);
    });
  }

  send(payload: unknown): void {
    this.socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  async waitFor(pred: (frame: { type: string }) => boolean, label: string, timeoutMs = 5_000): Promise<void> {
    const started = Date.now();
    for (;;) {
      if (this.frames.some(pred)) return;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`waitFor(${label}) timed out; frames: ${JSON.stringify(this.frames)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  close(): Promise<number> {
    this.socket.close();
    return this.closed;
  }

  terminate(): Promise<number> {
    this.socket.terminate();
    return this.closed;
  }
}

/** Capture the actual server peer to assert auth callback containment synchronously:
 * an escaped exception must fail an assertion, not strand ws's receiver teardown. */
async function openBoardPeer(client: BoardClient): Promise<WebSocket> {
  let peer: WebSocket | undefined;
  const emit = WebSocketServer.prototype.emit;
  const observer = vi.spyOn(WebSocketServer.prototype, 'emit').mockImplementation(function (this: WebSocketServer, event, ...args) {
    if (event === 'connection') peer = args[0] as WebSocket;
    return Reflect.apply(emit, this, [event, ...args]) as boolean;
  });
  try {
    await client.open();
    if (peer === undefined) throw new Error('board server peer was not connected');
    return peer;
  } finally { observer.mockRestore(); }
}

async function getJson(port: number, path: string, token: string | null): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

async function postJson(
  port: number,
  path: string,
  token: string | null,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** A job whose only live request was deferred before reaching its worker, with its recovery debt and
 * card exactly as the restart reconsideration opens them (#523). */
async function deferRequest(wired: Awaited<ReturnType<typeof boot>>, worktrees: InMemoryWorktreePort, repo: ReturnType<typeof makeFixtureRepo>, jobId: string, requestId: string): Promise<void> {
  const { api } = wired;
  api.addJob({ id: jobId, repo: 'demo-repo', title: jobId, briefing: `briefing for ${jobId}` });
  api.setJobStatus(jobId, 'working');
  await worktrees.createJobWorktree({ repoPath: repo.path, jobId });
  api.beginRebriefIntent({ jobId, note: 'redo the work', holder: 'silas-ops', requestId });
  expect(api.claimDirectiveDispatch(requestId)).toBe(true);
  const start = api.latestJobEventByRequestId(jobId, 'silas.directive-dispatch-started', requestId)!;
  api.recordDirectiveDispatchDeferral(api.directiveTurnIdentity(requestId), start.seq, 'a supervised producer held the lane');
  surfaceDirectiveRecovery({ ledger: api, notifications: wired.notifications }, requestId, 'deferred before reaching its worker');
}

describe('board server — HTTP API', () => {
  let harness: Awaited<ReturnType<typeof boot>>;

  beforeAll(async () => {
    harness = await boot('board-test-token');
  });

  it('G24 authenticated disposition succeeds and GET reads back durable ownership without changing job authority', async () => {
    const isolated = await boot('disposition-token');
    try {
      isolated.api.addJob({ id: 'disposition-job', repo: 'r', title: 'waiting for owner' });
      isolated.api.setJobStatus('disposition-job', 'blocked');
      const initial = await getJson(isolated.port, '/api/mailbox', 'disposition-token');
      const item = (initial.body as { items: { id: string; basis: string }[] }).items[0]!;
      const decision = isolated.api.recordDecision({ subject: item.id, decision: 'hold', covers: ['blocked'], reason: 'owner must authorize continuation', by: 'owner' });
      const input = { basis: item.basis, state: 'waiting', owner: 'owner', detail: 'do not restart', dependency: 'owner authorization', recheckAt: new Date(Date.now() + 60_000).toISOString(), references: [{ kind: 'decision', id: decision.id }] };
      const notificationsBefore = isolated.api.listNotifications();
      const written = await postJson(isolated.port, `/api/mailbox/${encodeURIComponent(item.id)}/disposition`, 'disposition-token', input);
      expect(written.status).toBe(200);
      expect(written.body).toMatchObject({ id: item.id, basis: item.basis, state: 'waiting', owner: 'owner', disposition: input, receipt: null });
      const page = await getJson(isolated.port, '/api/mailbox', 'disposition-token');
      expect(page.status).toBe(200);
      expect((page.body as { items: unknown[] }).items).toEqual([written.body]);
      const board = await getJson(isolated.port, '/api/board', 'disposition-token');
      expect((board.body as { mailbox: { items: unknown[] } }).mailbox.items).toEqual([written.body]);
      expect(isolated.api.getJob('disposition-job')?.status).toBe('blocked');
      expect(isolated.api.listNotifications()).toEqual(notificationsBefore);
    } finally { await isolated.close(); }
  });

  it('G09 malformed source evidence returns observable unavailability from /api/board', () => assertSourceUnavailable('/api/board'));
  it('G09 malformed source evidence returns observable unavailability from /api/mailbox', () => assertSourceUnavailable('/api/mailbox'));
  it('F03 malformed object fields make /api/board unavailable rather than clear', () => assertSourceUnavailable('/api/board', { pr_url: null, pr_open: 'true', mergeable_state: null, sha: null }));
  it('F03 malformed object fields make /api/mailbox unavailable rather than clear', () => assertSourceUnavailable('/api/mailbox', { pr_url: null, pr_open: 'true', mergeable_state: null, sha: null }));
  async function assertSourceUnavailable(path: string, payload: unknown = []): Promise<void> {
    const isolated = await boot('malformed-token');
    try {
      isolated.api.addJob({ id: 'malformed-job', repo: 'r', title: 'malformed evidence' });
      isolated.api.appendCustomEvent({ kind: 'github.branch-state', jobId: 'malformed-job', payload });
      expect(() => isolated.engine.mailbox.snapshot()).toThrow(/malformed PR evidence/);
      expect((await getJson(isolated.port, path, null)).status).toBe(401);
      const result = await getJson(isolated.port, path, 'malformed-token');
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ error: 'board_unavailable', detail: expect.stringContaining('malformed PR evidence') });
      expect(result.body).not.toHaveProperty('mailbox');
      const write = await postJson(isolated.port, '/api/mailbox/job%3Amalformed-job/disposition', 'malformed-token', {});
      expect(write.status).toBe(503);
      expect(write.body).toMatchObject({ error: 'board_unavailable' });
      expect(isolated.api.getJob('malformed-job')?.status).toBe('dispatched');
    } finally { await isolated.close(); }
  }

  it('GH-305 mailbox HTTP shares board identities, pages durably, and fences stale/invalid writes behind auth', async () => {
    const isolated = await boot('mailbox-test-token');
    try {
      isolated.api.addJob({ id: 'mail-http', repo: 'r', title: 'mailbox HTTP' });
      isolated.api.setJobStatus('mail-http', 'blocked');
      expect((await getJson(isolated.port, '/api/mailbox', null)).status).toBe(401);
      const page = await getJson(isolated.port, '/api/mailbox?limit=1', 'mailbox-test-token');
      expect(page.status).toBe(200);
      const item = (page.body as { items: { id: string; basis: string }[] }).items[0]!;
      const board = await getJson(isolated.port, '/api/board', 'mailbox-test-token');
      expect((board.body as { mailbox: { items: unknown[] } }).mailbox.items).toEqual((page.body as { items: unknown[] }).items);
      expect((await getJson(isolated.port, '/api/mailbox?limit=0', 'mailbox-test-token')).status).toBe(400);
      const path = `/api/mailbox/${encodeURIComponent(item.id)}/disposition`;
      const input = { basis: 'stale', state: 'waiting', owner: 'owner', detail: 'needs owner ruling', references: [] };
      expect((await postJson(isolated.port, path, null, input)).status).toBe(401);
      expect((await postJson(isolated.port, path, 'mailbox-test-token', input)).status).toBe(409);
      expect((await postJson(isolated.port, path, 'mailbox-test-token', { ...input, basis: item.basis })).status).toBe(400);
      expect(isolated.api.getJob('mail-http')?.status).toBe('blocked');
    } finally { await isolated.close(); }
  });

  it('GET /api/board: 401 without token, 401 with a bad token, snapshot with a valid one', async () => {
    const anon = await getJson(harness.port, '/api/board', null);
    expect(anon.status).toBe(401);
    const bad = await getJson(harness.port, '/api/board', 'wrong-token');
    expect(bad.status).toBe(401);
    const ok = await getJson(harness.port, '/api/board', 'board-test-token');
    expect(ok.status).toBe(200);
    expect(ok.body).toHaveProperty('repos');
    expect(ok.body).toHaveProperty('agents');
    expect(ok.body).toHaveProperty('notifications');
    // Only for a board tab opened before the update (OLD_PAGE_DECISIONS_FIELD).
    expect(ok.body).toHaveProperty('decisions', { ...OLD_PAGE_DECISIONS_FIELD });
    // Managed repository overview rides the same authenticated snapshot
    // additively; unwired producers render null (the web hides the section).
    expect(ok.body).toHaveProperty('repoOverview', null);
  });

  it('GET /api/board carries the additive repoOverview projection when wired', async () => {
    const view: RepoOverviewView = {
      rows: [
        {
          key: 'alpha',
          displayName: 'alpha',
          linked: true,
          provider: 'github',
          host: 'github.com',
          link: 'https://github.com/acme/alpha',
          linkReason: null,
          fullName: 'acme/alpha',
          openPrs: 2,
          openIssues: 3,
          run: {
            state: 'passed',
            status: 'completed',
            conclusion: 'success',
            workflow: 'CI',
            branch: 'main',
            runNumber: 4,
            url: 'https://github.com/acme/alpha/actions/runs/4',
            runCreatedAt: '2026-10-07T10:00:00.000Z',
            runStartedAt: '2026-10-07T10:00:00.000Z',
            runUpdatedAt: '2026-10-07T10:05:00.000Z',
          },
          freshness: 'fresh',
          checkedAt: '2026-10-07T10:06:00.000Z',
          lastAttemptAt: '2026-10-07T10:06:00.000Z',
          error: null,
        },
      ],
    };
    const wired = await boot('board-test-token', { repoOverview: () => view });
    try {
      const body = (await getJson(wired.port, '/api/board', 'board-test-token')).body as { repoOverview: unknown };
      expect(body.repoOverview).toEqual(view);
    } finally {
      await wired.close();
    }
  });

  it('#712 Undo answers only the paired board, with the revert, a named refusal or GitHub\'s failure', async () => {
    const seen: string[] = [];
    const wired = await boot('undo-token', {
      undoAutoMerge: async (id) => {
        seen.push(id);
        if (id === 'missing') throw new AutoMergeUndoRefusal('not_found', 'not a merge GC made');
        if (id === 'busy') throw new AutoMergeUndoRefusal('in_progress', 'already asking');
        if (id === 'down') throw new GhApiError('revert: down');
        if (id === 'refused') throw new AutoMergeUndoFailed('GitHub did not open a revert of acme/app PR #7', ['GitHub said: "Not revertible".', 'Press Undo again.'], new GhApiError('raw gh text'));
        return { revertNumber: 9, revertUrl: 'https://github.com/acme/app/pull/9', already: false };
      },
    });
    const bare = await boot('undo-token');
    try {
      expect((await postJson(wired.port, '/api/merge/undo', null, { notificationId: 'merged' })).status).toBe(401);
      expect((await postJson(wired.port, '/api/merge/undo', 'wrong', { notificationId: 'merged' })).status).toBe(401);
      expect(seen).toEqual([]);
      expect(await postJson(wired.port, '/api/merge/undo', 'undo-token', { notificationId: 'merged' }))
        .toEqual({ status: 200, body: { revertNumber: 9, revertUrl: 'https://github.com/acme/app/pull/9', already: false } });
      expect(await postJson(wired.port, '/api/merge/undo', 'undo-token', { notificationId: 'missing' })).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(await postJson(wired.port, '/api/merge/undo', 'undo-token', { notificationId: 'busy' })).toMatchObject({ status: 409, body: { error: 'in_progress' } });
      const down = await postJson(wired.port, '/api/merge/undo', 'undo-token', { notificationId: 'down' });
      expect(down).toMatchObject({ status: 502, body: { error: 'github_failed' } });
      expect((down.body as { detail: string }).detail).toContain('GC stays stopped in this repository');
      expect((down.body as { detail: string }).detail).not.toContain('revert: down');
      // The row's own words, never gh's raw error (#712 review L-e).
      expect(await postJson(wired.port, '/api/merge/undo', 'undo-token', { notificationId: 'refused' })).toEqual({ status: 502, body: {
        error: 'github_failed',
        detail: 'GitHub did not open a revert of acme/app PR #7. GitHub said: "Not revertible". Press Undo again. GC stays stopped in this repository.',
      } });
      expect((await postJson(wired.port, '/api/merge/undo', 'undo-token', {})).status).toBe(400);
      expect(seen).toEqual(['merged', 'missing', 'busy', 'down', 'refused']);
      expect(await postJson(bare.port, '/api/merge/undo', 'undo-token', { notificationId: 'merged' })).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    } finally {
      await wired.close();
      await bare.close();
    }
  });

  it('MERGE answers only the paired board, with the merge, a named refusal or GitHub\'s failure', async () => {
    const seen: string[] = [];
    const wired = await boot('merge-token', {
      mergeOwnerPr: async (jobId, sha) => {
        seen.push(`${jobId}@${sha}`);
        if (jobId === 'missing') throw new OwnerMergeRefusal('not_found', 'unknown');
        if (jobId === 'moved') throw new OwnerMergeRefusal('not_ready', 'a newer commit was pushed');
        if (jobId === 'down') throw new OwnerMergeFailed('may or may not be merged', new Error('raw gh text'));
        return { merged: true, number: 7, url: 'https://github.com/acme/app/pull/7' };
      },
    });
    const bare = await boot('merge-token');
    const post = (jobId: string, token: string | null = 'merge-token') => postJson(wired.port, '/api/merge/owner', token, { jobId, sha: 'abc' });
    try {
      expect((await post('ok', null)).status).toBe(401);
      expect((await post('ok', 'wrong')).status).toBe(401);
      expect((await postJson(wired.port, '/api/merge/owner', 'merge-token', { jobId: 'ok' })).status).toBe(400);
      expect(seen).toEqual([]);
      expect(await post('ok')).toEqual({ status: 200, body: { merged: true, number: 7, url: 'https://github.com/acme/app/pull/7' } });
      expect(await post('missing')).toMatchObject({ status: 404, body: { error: 'not_found' } });
      expect(await post('moved')).toEqual({ status: 409, body: { error: 'not_ready', detail: 'a newer commit was pushed' } });
      expect(await post('down')).toEqual({ status: 502, body: { error: 'github_failed', detail: 'may or may not be merged' } });
      expect(seen).toEqual(['ok@abc', 'missing@abc', 'moved@abc', 'down@abc']);
      expect((await postJson(bare.port, '/api/merge/owner', 'merge-token', { jobId: 'ok', sha: 'abc' })).status).toBe(503);
    } finally {
      await wired.close();
      await bare.close();
    }
  });

  it('#523 binning a deferred request is closed out by the service through the status route, wired with binningCloseoutRoute', async () => {
    // The production composition: the route is bound before the closeout
    // exists (main.ts builds the board first) and assigned once it does.
    let closeout: CanceledRequestCloseout | undefined;
    const wired = await boot('board-test-token', { binningCloseout: binningCloseoutRoute(() => closeout) });
    const dir = mkdtempSync(join(tmpdir(), 'gru-board-closeout-'));
    const repo = makeFixtureRepo('board-closeout-app');
    try {
      const { api, port } = wired;
      const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), api);
      const defer = (jobId: string, requestId: string): Promise<void> => deferRequest(wired, worktrees, repo, jobId, requestId);
      await defer('job-cancel', 'req-cancel');
      // Until the closeout exists the route is today's: the live request refuses the bin.
      const early = await postJson(port, '/api/jobs/job-cancel/status', 'board-test-token', { status: 'binned', by: 'gru' });
      expect(early.status).toBe(400);
      expect((early.body as { detail: string }).detail).toMatch(/live directive request.*req-cancel \(dispatching\)/u);
      expect(api.getJob('job-cancel')?.status).toBe('working');

      let blockers: string[] = ['restart retry scheduled'];
      closeout = new CanceledRequestCloseout({ ledger: api, worktrees, pendingProducerBlockers: () => blockers });
      // Auth and body validation come first; neither mutates.
      const seq = api.latestEventSeq();
      expect((await postJson(port, '/api/jobs/job-cancel/status', null, { status: 'binned', by: 'gru' })).status).toBe(401);
      const tooLong = await postJson(port, '/api/jobs/job-cancel/status', 'board-test-token', { status: 'binned', reason: 'x'.repeat(501) });
      expect(tooLong.status).toBe(400);
      expect(tooLong.body).toMatchObject({ error: 'invalid_reason' });
      // A guard that refuses is a typed 409 with the guard's own code, and writes nothing.
      const refused = await postJson(port, '/api/jobs/job-cancel/status', 'board-test-token', { status: 'binned', by: 'gru' });
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({ error: 'request_closeout_refused', blockers: [{ code: 'live_work', detail: 'restart retry scheduled' }] });
      expect(api.latestEventSeq()).toBe(seq);
      blockers = [];
      const done = await postJson(port, '/api/jobs/job-cancel/status', 'board-test-token', { status: 'binned', by: 'gru', reason: 'canceled by Gru' });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ id: 'job-cancel', status: 'binned', briefing: 'briefing for job-cancel', closeout: { state: 'complete', generation: 1 } });
      expect(api.getDirective('req-cancel')).toMatchObject({ state: 'retired', retiredBy: 'canceled-request-closeout' });
      expect(api.findNotificationByKind('silas.directive-unreconciled.req-cancel', 'active')).toBeNull();
      expect(api.findNotificationByKind('silas.directive-unreconciled.req-cancel', 'any')).toMatchObject({ resolvedBy: 'canceled-request-closeout', ackedAt: null });
      expect(api.listJobEvents('job-cancel').filter((event) => (event.payload as { by?: unknown }).by === 'owner')).toEqual([]);
      // A repeat answers from the completed closeout and writes nothing.
      const before = api.latestEventSeq();
      const again = await postJson(port, '/api/jobs/job-cancel/status', 'board-test-token', { status: 'binned', by: 'gru' });
      expect(again.status).toBe(200);
      expect((again.body as { closeout: unknown }).closeout).toEqual((done.body as { closeout: unknown }).closeout);
      expect(again.body).toMatchObject({ id: 'job-cancel', briefing: 'briefing for job-cancel' });
      expect(api.latestEventSeq()).toBe(before);
      // Any job outside the eligibility rule takes today's path, response unchanged.
      api.addJob({ id: 'job-plain', repo: 'demo-repo', title: 'plain' });
      const plain = await postJson(port, '/api/jobs/job-plain/status', 'board-test-token', { status: 'binned' });
      expect(plain.status).toBe(200);
      expect(plain.body).not.toHaveProperty('closeout');
      expect((plain.body as { status: string }).status).toBe('binned');
    } finally {
      await wired.close();
      repo.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#523 a status request other than binned never reaches the closeout, whatever the job holds', async () => {
    let closeout: CanceledRequestCloseout | undefined;
    const wired = await boot('board-test-token', { binningCloseout: binningCloseoutRoute(() => closeout) });
    const dir = mkdtempSync(join(tmpdir(), 'gru-board-closeout-pause-'));
    const repo = makeFixtureRepo('board-closeout-pause-app');
    try {
      const { api, port } = wired;
      const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), api);
      closeout = new CanceledRequestCloseout({ ledger: api, worktrees, pendingProducerBlockers: () => [] });
      await deferRequest(wired, worktrees, repo, 'job-pause', 'req-pause');
      const before = api.latestEventSeq();
      const parked = await postJson(port, '/api/jobs/job-pause/status', 'board-test-token', { status: 'parked', by: 'gru', reason: 'pause, not cancel' });
      expect(parked.status).toBe(200);
      expect(parked.body).toMatchObject({ id: 'job-pause', status: 'parked' });
      expect(parked.body).not.toHaveProperty('closeout');
      expect(api.getJob('job-pause')?.status).toBe('parked');
      expect(api.getDirective('req-pause')?.state).toBe('dispatching');
      expect(api.latestCloseoutForJob('job-pause')).toBeNull();
      expect(api.listJobEvents('job-pause').filter((event) => event.seq > before).map((event) => event.kind)).not.toContain('silas.closeout-intent');
      // Resuming is as plain.
      expect((await postJson(port, '/api/jobs/job-pause/status', 'board-test-token', { status: 'working', by: 'gru' })).status).toBe(200);
      expect(api.latestCloseoutForJob('job-pause')).toBeNull();
    } finally {
      await wired.close();
      repo.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('machine disposition is authenticated, requires an action detail, and never resolves an owner stop', async () => {
    const { api, port } = harness;
    const machine = api.recordNotification({ id: 'machine-disposition', kind: 'test', routing: 'action-required', severity: 'error', title: 'Fix me' });
    const owner = api.recordNotification({ id: 'owner-disposition', kind: 'test', routing: 'needs-owner', severity: 'info', title: 'Ask owner' });
    const path = `/api/notifications/${machine.id}/disposition`;
    expect((await postJson(port, path, null, { detail: 'Fixed' })).status).toBe(401);
    expect((await postJson(port, path, 'wrong-token', { detail: 'Fixed' })).status).toBe(401);
    expect((await postJson(port, path, 'board-test-token', {})).status).toBe(400);
    expect((await postJson(port, path, 'board-test-token', { detail: '   ' })).status).toBe(400);
    // An UNDECIDED owner stop is refused with a typed 409 (a decided row
    // resolves through the same route after its follow-through).
    expect((await postJson(port, `/api/notifications/${owner.id}/disposition`, 'board-test-token', { detail: 'No' }))).toMatchObject({
      status: 409,
      body: { error: 'decision_refused', code: 'undecided' },
    });
    expect(api.getNotification(machine.id)?.resolvedAt).toBeNull();
    const resolved = await postJson(port, path, 'board-test-token', { detail: 'Opened repair lane' });
    expect(resolved).toMatchObject({ status: 200, body: { resolvedBy: 'gru', ackedAt: null } });
    expect(api.getNotification(machine.id)?.resolvedAt).not.toBeNull();
    expect(api.getNotification(owner.id)?.resolvedAt).toBeNull();
    expect((await postJson(port, path, 'board-test-token', { detail: 'duplicate' })).status).toBe(200);
    expect(api.listEventsAfter(0, { kinds: ['notification.resolved'] }).filter((e) => (e.payload as { id?: string }).id === machine.id)).toMatchObject([
      { payload: { id: machine.id, by: 'gru', detail: 'Opened repair lane' } },
    ]);
  });

  it('disposition audit records bearer provenance honestly and validates a declared actor (#99)', async () => {
    const { api, port } = harness;
    const mk = (id: string) => api.recordNotification({ id, kind: 'test', routing: 'action-required', severity: 'error', title: id });
    const events = (id: string) => api.listEventsAfter(0, { kinds: ['notification.resolved'] }).filter((e) => (e.payload as { id?: string }).id === id);
    const undeclared = mk('actor-undeclared');
    await postJson(port, `/api/notifications/${undeclared.id}/disposition`, 'board-test-token', { detail: 'Handled' });
    expect(events(undeclared.id)).toMatchObject([
      { payload: { by: 'gru', credential: 'shared-bearer', declaredActor: null } },
    ]);
    const declared = mk('actor-declared');
    await postJson(port, `/api/notifications/${declared.id}/disposition`, 'board-test-token', { detail: 'Handled', actor: 'gru' });
    expect(events(declared.id)).toMatchObject([
      { payload: { by: 'gru', credential: 'shared-bearer', declaredActor: 'gru' } },
    ]);
    // A caller declaring itself as something else cannot produce a Gru disposition.
    const forged = mk('actor-forged');
    for (const actor of ['owner', 'web', 5]) {
      const refused = await postJson(port, `/api/notifications/${forged.id}/disposition`, 'board-test-token', { detail: 'x', actor });
      expect(refused.status).toBe(400);
    }
    expect(api.getNotification(forged.id)?.resolvedAt).toBeNull();
    expect(events(forged.id)).toEqual([]);
  });

  it('validates authenticated Gru owner escalation and places it only in FOR YOU', async () => {
    const { api, port } = harness;
    const path = '/api/notifications/needs-owner';
    for (const token of [null, 'wrong-token']) {
      expect((await postJson(port, path, token, { title: 'Owner call', detail: 'Approve external merge' })).status).toBe(401);
    }
    for (const body of [{}, { title: '  ', detail: 'x' }, { title: 'x', detail: '\n' }, { title: 'x'.repeat(501), detail: 'y' }, { title: 'Owner call', detail: 'Approve external merge' }]) {
      expect((await postJson(port, path, 'board-test-token', body)).status).toBe(400);
    }
    // A complete typed decision whose face breaks the plain-language standard
    // is a 400, not a stored card: the boundary refuses it before write (#570).
    const breakerFace = { ...ownerMergeDecision(), question: 'Gru breaker is open; authorized re-arm required' };
    expect((await postJson(port, path, 'board-test-token', { title: 'Owner call', detail: 'Approve external merge', decision: breakerFace })))
      .toMatchObject({ status: 400, body: { error: 'bad_request' } });
    const before = api.countPendingActionRequiredIncludingReceipts();
    const decision = ownerMergeDecision();
    const created = await postJson(port, path, 'board-test-token', { title: 'Owner call', detail: 'Approve external merge', decision });
    expect(created).toMatchObject({
      status: 201,
      body: {
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        title: 'Owner call',
        ackedAt: null,
        decidedAt: null,
        decision: { question: 'Approve the external merge?', reservedClass: 'merge' },
      },
    });
    expect(api.countPendingActionRequiredIncludingReceipts()).toBe(before); // never loops into Gru's machine queue
    const row = created.body as { id: string };
    expect(api.getNotification(row.id)).toMatchObject({ detail: 'Approve external merge', shownAt: null });
    expect((await getJson(port, '/api/board', 'board-test-token')).body).toMatchObject({ unackedNeedsOwner: expect.any(Number) });
    // Decision submission carries the displayed decision snapshot so a
    // reused option id cannot silently bind an old label to new meaning.
    // Recording remains idempotent and never resolves the row — a decision
    // receipt is not follow-through.
    const missingDisplayedDecision = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', { optionId: 'approve', by: 'web' });
    expect(missingDisplayedDecision).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    const decided = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
      optionId: 'approve', by: 'web', expectedDecision: decision,
    });
    expect(decided).toMatchObject({ status: 200, body: { decidedOption: 'approve', decidedBy: 'web', resolvedAt: null, ackedAt: null } });
    expect((decided.body as { decidedAt: string | null }).decidedAt).not.toBeNull();
    const replay = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
      optionId: 'approve', expectedDecision: decision,
    });
    expect(replay.status).toBe(200); // idempotent replay
    const changed = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
      optionId: 'keep', expectedDecision: decision,
    });
    expect(changed).toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_recorded' } });
    const unknownOption = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
      optionId: 'nope', expectedDecision: decision,
    });
    expect(unknownOption).toMatchObject({ status: 400, body: { error: 'decision_refused', code: 'unknown_option' } });
    const notOwner = await postJson(port, '/api/notifications/does-not-exist/decision', 'board-test-token', {
      optionId: 'approve', expectedDecision: decision,
    });
    expect(notOwner.status).toBe(404);
    const decisionEvents = api
      .listEvents({ limit: 100 })
      .filter((event) => event.kind === 'notification.decision' && (event.payload as { id?: string }).id === row.id);
    expect(decisionEvents).toHaveLength(1);
    // The snapshot projection carries the typed decision and its recorded
    // state to BOTH owner surfaces (the only server→web transport).
    const board = (await getJson(port, '/api/board', 'board-test-token')).body as {
      notifications: { id: string; decision?: { question?: string } | null; decidedAt?: string | null; decidedOption?: string | null }[];
    };
    const projected = board.notifications.find((entry) => entry.id === row.id);
    expect(projected?.decision).toMatchObject({ question: 'Approve the external merge?' });
    expect(projected?.decidedAt).toBeTruthy();
    expect(projected?.decidedOption).toBe('approve');
    // An ack can never erase a typed owner question.
    const ackRefused = await postJson(port, `/api/notifications/${row.id}/ack`, 'board-test-token', { by: 'web' });
    expect(ackRefused).toMatchObject({ status: 409, body: { error: 'decision_required' } });
    // Follow-through resolution: a DECIDED row resolves with the action
    // detail; an UNDECIDED owner row refuses (resolution never silences an
    // unanswered question).
    const undecided = await postJson(port, path, 'board-test-token', { title: 'Second call', detail: 'evidence', decision });
    const undecidedId = (undecided.body as { id: string }).id;
    const refusedResolve = await postJson(port, `/api/notifications/${undecidedId}/disposition`, 'board-test-token', { detail: 'premature' });
    expect(refusedResolve).toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'undecided' } });
    const resolved = await postJson(port, `/api/notifications/${row.id}/disposition`, 'board-test-token', { detail: 'Executed the approved prep', actor: 'gru' });
    expect(resolved).toMatchObject({ status: 200, body: { resolvedBy: 'gru', decidedOption: 'approve', ackedAt: null } });
    expect(api.getNotification(row.id)).toMatchObject({ resolvedBy: 'gru' });
    // #396: owner follow-through records the same bearer provenance as a
    // machine disposition (#99) — the role, the credential class and the
    // caller-declared actor, never a claimed identity.
    const followThrough = api.listEventsAfter(0, { kinds: ['notification.resolved'] })
      .filter((event) => (event.payload as { id?: string }).id === row.id);
    expect(followThrough).toMatchObject([
      { payload: { by: 'gru', owner_decision: 'approve', credential: 'shared-bearer', declaredActor: 'gru' } },
    ]);
  });

  it("records the owner's note with the decision: blank is none, a long one is refused by name, Gru's snapshot carries it", async () => {
    const { api, port } = harness;
    const path = '/api/notifications/needs-owner';
    const decision = ownerMergeDecision();
    const post = async (title: string): Promise<string> =>
      ((await postJson(port, path, 'board-test-token', { title, detail: 'evidence', decision })).body as { id: string }).id;
    const decide = (id: string, body: Record<string, unknown>) =>
      postJson(port, `/api/notifications/${id}/decision`, 'board-test-token', { optionId: 'approve', by: 'web', expectedDecision: decision, ...body });
    // FOR YOU "Add context or ask": one over the Plan room's bound is
    // refused by name and records nothing; the owner's words stay theirs.
    const long = await post('Note too long');
    const refused = await decide(long, { note: 'n'.repeat(1_001) });
    expect(refused).toMatchObject({ status: 400, body: { error: 'bad_note', code: 'note_too_long' } });
    expect((refused.body as { detail: string }).detail).toContain('at most 1000');
    expect(api.getNotification(long)).toMatchObject({ decidedAt: null, decidedOption: null, decidedNote: null });
    for (const note of [5, { text: 'x' }]) {
      expect(await decide(long, { note })).toMatchObject({ status: 400, body: { error: 'bad_note', code: 'note_not_text' } });
    }
    expect(await decide(long, { note: 'ok\u0007' })).toMatchObject({ status: 400, body: { error: 'bad_note', code: 'note_bad_characters' } });
    // Trimmed, line breaks kept; the reply, the row, the event and the
    // snapshot all carry it.
    const noted = await post('Noted');
    const decided = await decide(noted, { note: '  Only after Friday.\r\nKeep the flag.  ' });
    expect(decided).toMatchObject({ status: 200, body: { decidedOption: 'approve', decidedNote: 'Only after Friday.\nKeep the flag.' } });
    const event = api.listEvents({ limit: 200 }).find((entry) => entry.kind === 'notification.decision' && (entry.payload as { id?: string }).id === noted);
    expect(event?.payload).toMatchObject({ optionId: 'approve', note: 'Only after Friday.\nKeep the flag.' });
    const board = (await getJson(port, '/api/board', 'board-test-token')).body as { notifications: { id: string; decidedNote?: string | null }[] };
    expect(board.notifications.find((entry) => entry.id === noted)?.decidedNote).toBe('Only after Friday.\nKeep the flag.');
    // The same choice and note replays; another note is refused, never swapped in.
    expect((await decide(noted, { note: 'Only after Friday.\nKeep the flag.' })).status).toBe(200);
    expect(await decide(noted, { note: 'Something else' })).toMatchObject({ status: 409, body: { code: 'decision_recorded' } });
    expect(api.getNotification(noted)?.decidedNote).toBe('Only after Friday.\nKeep the flag.');
    // Blank and absent are no note.
    const blank = await post('Blank note');
    expect(await decide(blank, { note: '   \n ' })).toMatchObject({ status: 200, body: { decidedNote: null } });
    const absent = await post('No note');
    expect(await decide(absent, {})).toMatchObject({ status: 200, body: { decidedNote: null } });
    expect(DECISION_NOTE_MAX_CHARS).toBe(PLAN_NOTE_MAX_CHARS);
  });

  it("refuses a note on a card GC's own code carries out, at the route and at the ledger, and says so on the board", async () => {
    const { api, port, notifications } = harness;
    const decision = ownerMergeDecision();
    // GC's own code carries the option out the moment it is recorded: a
    // note there would be read by nobody, so it is refused by name.
    const disk = notifications.post({ kind: 'disk.reclaim-proposal', routing: 'needs-owner', severity: 'error', title: 'Free disk space?', detail: 'evidence', decision });
    const refused = await postJson(port, `/api/notifications/${disk.id}/decision`, 'board-test-token', { optionId: 'approve', by: 'web', expectedDecision: decision, note: 'Only after Friday.' });
    expect(refused).toMatchObject({ status: 400, body: { error: 'bad_note', code: 'note_not_taken' } });
    expect((refused.body as { detail: string }).detail).toContain('ask Gru first');
    expect(api.getNotification(disk.id)).toMatchObject({ decidedAt: null, decidedOption: null, decidedNote: null });
    // The ledger's write boundary refuses it again, for any caller.
    expect(() => api.recordNotificationDecision(disk.id, 'approve', 'web', undefined, 'Only after Friday.'))
      .toThrow(expect.objectContaining({ name: 'DecisionNoteError', code: 'note_not_taken' }));
    expect(api.getNotification(disk.id)).toMatchObject({ decidedAt: null, decidedNote: null });
    // The board learns which cards these are from the server.
    const gruCard = ((await postJson(port, '/api/notifications/needs-owner', 'board-test-token', { title: 'Gru carries this', detail: 'evidence', decision })).body as { id: string }).id;
    const board = (await getJson(port, '/api/board', 'board-test-token')).body as { notifications: { id: string; carriedOutByGc?: boolean }[] };
    expect(board.notifications.find((entry) => entry.id === disk.id)?.carriedOutByGc).toBe(true);
    expect(board.notifications.find((entry) => entry.id === gruCard)?.carriedOutByGc).toBe(false);
    // Without a note the option records as before.
    expect(await postJson(port, `/api/notifications/${disk.id}/decision`, 'board-test-token', { optionId: 'approve', by: 'web', expectedDecision: decision }))
      .toMatchObject({ status: 200, body: { decidedOption: 'approve', decidedNote: null } });
  });

  it('a replay on a pre-upgrade row that records the option without a time stores the note it carries, or refuses another one', async () => {
    const { api, port } = harness;
    const decision = ownerMergeDecision();
    const db = (api as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
    const post = async (title: string): Promise<string> =>
      ((await postJson(port, '/api/notifications/needs-owner', 'board-test-token', { title, detail: 'evidence', decision })).body as { id: string }).id;
    const decide = (id: string, body: Record<string, unknown>) =>
      postJson(port, `/api/notifications/${id}/decision`, 'board-test-token', { optionId: 'approve', by: 'web', expectedDecision: decision, ...body });
    const partial = await post('Option only, no time');
    db.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(partial);
    const replay = await decide(partial, { note: 'Only after Friday.' });
    expect(replay).toMatchObject({ status: 200, body: { decidedOption: 'approve', decidedAt: expect.any(String), decidedNote: 'Only after Friday.' } });
    expect(api.getNotification(partial)?.decidedNote).toBe('Only after Friday.');
    const event = api.listEvents({ limit: 500 }).filter((entry) => entry.kind === 'notification.decision' && (entry.payload as { id?: string }).id === partial);
    expect(event.map((entry) => entry.payload)).toMatchObject([{ optionId: 'approve', note: 'Only after Friday.' }]);
    // A row that somehow holds a note already keeps it: another is refused.
    const noted = await post('Option and note, no time');
    db.prepare("UPDATE notifications SET decided_option = 'approve', decided_note = 'First words.' WHERE id = ?").run(noted);
    expect(await decide(noted, { note: 'Other words.' })).toMatchObject({ status: 409, body: { code: 'decision_recorded' } });
    expect(api.getNotification(noted)).toMatchObject({ decidedAt: null, decidedNote: 'First words.' });
  });

  it('needs-owner carries an optional https decision link with a plain label, refuses unsafe ones and projects it in the board snapshot', async () => {
    const { api, port } = harness;
    const path = '/api/notifications/needs-owner';
    const decision = {
      ...ownerMergeDecision(),
      link: { url: 'https://github.com/example/demo/pull/163', label: 'Open the staging promotion pull request' },
    };
    const count = () => api.listNotifications({ limit: 500 }).filter((n) => n.kind === 'gru.owner-escalation').length;
    const before = count();
    for (const link of [
      { url: 'http://github.com/example/demo/pull/163', label: 'Open the pull request' },
      { url: 'https://user:pass@github.com/example/demo/pull/163', label: 'Open the pull request' },
      { url: 'https://github.com:8443/example/demo/pull/163', label: 'Open the pull request' },
      { url: 'https://github.com/example/demo/pull/163\n', label: 'Open the pull request' },
      { url: 'https://github.com/example/demo/pull/ 163', label: 'Open the pull request' },
      { url: 'https://github.com/example/demo/pull/163', label: '' },
      { url: 'https://github.com/example/demo/pull/163', label: '\u200b' },
      { url: 'https://github.com/example/demo/pull/163', label: '\u0301' },
      { url: 'https://github.com/example/demo/pull/163', label: 'Open\u202ePR' },
      { url: 'https://github.com/example/demo/pull/163', label: 'Open\tPR' },
      { url: 'https://github.com/example/demo/pull/163', label: 'Open\nPR' },
      { url: 'https://github.com/example/demo/pull/163', label: 'Open the breaker page' },
      { url: 'https://github.com/example/demo/pull/163', label: 'x'.repeat(121) },
    ]) {
      expect(
        await postJson(port, path, 'board-test-token', { title: 'Owner call', detail: 'evidence', decision: { ...decision, link } }),
        JSON.stringify(link),
      ).toMatchObject({ status: 400, body: { error: 'bad_request' } });
    }
    expect(count()).toBe(before);
    const created = await postJson(port, path, 'board-test-token', { title: 'Owner call', detail: 'evidence', decision });
    expect(created).toMatchObject({ status: 201, body: { decision: { link: decision.link } } });
    const id = (created.body as { id: string }).id;
    const board = (await getJson(port, '/api/board', 'board-test-token')).body as {
      notifications: { id: string; decision?: { link?: unknown } | null }[];
    };
    expect(board.notifications.find((entry) => entry.id === id)?.decision?.link).toEqual(decision.link);
    // The browser echoes the displayed link with its choice; the answered
    // row keeps the link and stays open for follow-through.
    const decided = await postJson(port, `/api/notifications/${id}/decision`, 'board-test-token', {
      optionId: 'approve', by: 'web', expectedDecision: decision,
    });
    expect(decided).toMatchObject({
      status: 200,
      body: { decidedOption: 'approve', resolvedAt: null, decision: { link: decision.link } },
    });
    // A 120-character label is the accepted upper bound.
    const maxLabelDecision = { ...decision, link: { ...decision.link, label: 'x'.repeat(120) } };
    const keyedDecision = maxLabelDecision;
    const keyed = await postJson(port, path, 'board-test-token', {
      title: 'Keyed merge call', detail: 'evidence', decision: keyedDecision, idempotencyKey: 'link-691',
    });
    expect(keyed.status).toBe(201);
    expect(
      await postJson(port, path, 'board-test-token', {
        title: 'Keyed merge call',
        detail: 'evidence',
        decision: { ...keyedDecision, link: { ...keyedDecision.link, label: 'Open another page' } },
        idempotencyKey: 'link-691',
      }),
    ).toMatchObject({ status: 409, body: { error: 'idempotency_conflict' } });
    // The choice echo must carry the displayed link: omitting or changing it
    // is a stale decision and records nothing.
    const keyedId = (keyed.body as { id: string }).id;
    const { link: _omittedLink, ...withoutLink } = keyedDecision;
    for (const stale of [
      withoutLink,
      { ...keyedDecision, link: { ...keyedDecision.link, label: 'Open another page' } },
      { ...keyedDecision, link: { ...keyedDecision.link, url: 'https://github.com/example/demo/pull/164' } },
    ]) {
      expect(
        await postJson(port, `/api/notifications/${keyedId}/decision`, 'board-test-token', {
          optionId: 'approve', by: 'web', expectedDecision: stale,
        }),
      ).toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_changed' } });
    }
    expect(api.getNotification(keyedId)?.decidedAt).toBeNull();
  });

  it('withdraws an undecided Gru escalation through the authenticated route, and refuses the amended cases by type', async () => {
    const withdrawalLogs: { readonly level: LogLevel; readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
    const isolated = await boot('withdraw-token', { log: (level, msg, fields) => { withdrawalLogs.push({ level, msg, fields }); } });
    try {
      const path = '/api/notifications/needs-owner';
      const decision = ownerMergeDecision();
      const created = await postJson(isolated.port, path, 'withdraw-token', {
        title: 'Retract the merge question?', detail: 'evidence', decision,
      });
      const id = (created.body as { id: string }).id;
      // The route is authenticated; a malformed body never reaches the ledger.
      expect((await postJson(isolated.port, `/api/notifications/${id}/withdraw`, null, { by: 'gru', reason: 'x' })).status).toBe(401);
      for (const body of [{}, { by: 'gru' }, { reason: 'x' }, { by: '  ', reason: 'x' }, { by: 'gru', reason: '  ' }, { by: 5, reason: 'x' }]) {
        expect(
          await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', body),
          JSON.stringify(body),
        ).toMatchObject({ status: 400, body: { error: 'bad_request' } });
      }
      // Unknown id is 404, and a non-`gru.owner-escalation` kind is outside
      // the route even when it reached needs-owner another way.
      expect((await postJson(isolated.port, '/api/notifications/does-not-exist/withdraw', 'withdraw-token', { by: 'gru', reason: 'job-123 healed' })).status).toBe(404);
      expect((await postJson(isolated.port, '/api/notifications/does-not-exist/withdraw', 'withdraw-token', { by: 'gru', reason: 'healed\u0007' })).status).toBe(404);
      const other = isolated.api.recordNotification({
        id: 'other-owner-card', kind: 'supervision.loop-stall', routing: 'needs-owner', severity: 'error',
        title: 'A machine stop reached the owner surface',
      });
      expect(await postJson(isolated.port, `/api/notifications/${other.id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'not_withdrawable' } });
      const machine = isolated.api.recordNotification({ id: 'machine-row', kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Breaker' });
      expect(await postJson(isolated.port, `/api/notifications/${machine.id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'not_withdrawable' } });
      // A reason with machine vocabulary or raw control bytes is refused
      // before the card closes.
      expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'healed\u0007' }))
        .toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'healed\nnow' }))
        .toMatchObject({ status: 400, body: { error: 'bad_request' } });
      for (const reason of ['healed\tnow', 'healed\u0085now', 'healed\u2028now', 'healed\u202enow', 'healed\u200bnow', 'healed\u00adnow', 'healed\ufeffnow']) {
        // The refusal names what it refuses, not only "control characters".
        expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', { by: 'gru', reason }), JSON.stringify(reason))
          .toMatchObject({ status: 400, body: { error: 'bad_request', detail: expect.stringMatching(/no tab or line break.*zero-width mark/u) } });
      }
      // The declared `by` never reaches the durable row, which keeps the
      // existing producer-withdrawn shape.
      const reason = 'The merge no longer needs your answer.';
      const withdrawn = await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', { by: 'gru', reason });
      expect(withdrawn).toMatchObject({
        status: 200,
        body: {
          id,
          resolvedBy: 'producer-withdrawn',
          resolutionDetail: reason,
          decision: { question: 'Approve the external merge?' },
        },
      });
      expect((withdrawn.body as Record<string, unknown>)).not.toHaveProperty('withdrawnBy');
      // A1: the route's `by` is recorded on its request log, not the row.
      const logged = () => withdrawalLogs.filter((entry) => entry.msg === 'notification withdrawal' && entry.fields?.['id'] === id).map((entry) => entry.fields);
      expect(logged()).toEqual([{ id, by: 'gru', outcome: 'withdrawn' }]);
      const events = isolated.api.listEventsAfter(0, { kinds: ['notification.resolved'] }).filter((event) => {
        return (event.payload as { id?: string }).id === id;
      });
      expect(events).toMatchObject([{ payload: { by: 'producer-withdrawn', detail: reason, withdrawn: true } }]);
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({ id, by: 'producer-withdrawn', detail: reason, withdrawn: true });
      // A replay with a DIFFERENT reason answers the same row and writes
      // nothing: the full resolved stream for the id is unchanged.
      const streamOf = (notificationId: string) => isolated.api.listEventsAfter(0, { kinds: ['notification.resolved'] })
        .filter((event) => (event.payload as { id?: string }).id === notificationId);
      const beforeReplay = streamOf(id);
      expect(beforeReplay).toHaveLength(1);
      const replay = await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-token', {
        by: 'gru', reason: 'A different reason that must not overwrite.',
      });
      expect(replay.status).toBe(200);
      expect(logged()).toEqual([{ id, by: 'gru', outcome: 'withdrawn' }, { id, by: 'gru', outcome: 'replayed' }]);
      expect(replay.body).toEqual(withdrawn.body);
      expect(streamOf(id)).toEqual(beforeReplay);
      // A card the pre-existing producer path already withdrew replays too.
      const legacy = await postJson(isolated.port, path, 'withdraw-token', { title: 'A legacy retraction?', detail: 'evidence', decision });
      const legacyId = (legacy.body as { id: string }).id;
      isolated.api.withdrawOwnerProposal(legacyId, 'The condition healed before the route was used.');
      const legacyBefore = streamOf(legacyId);
      const legacyReplay = await postJson(isolated.port, `/api/notifications/${legacyId}/withdraw`, 'withdraw-token', {
        by: 'gru', reason: 'A different reason that must not overwrite.',
      });
      expect(legacyReplay).toMatchObject({ status: 200, body: { id: legacyId, resolvedBy: 'producer-withdrawn', resolutionDetail: 'The condition healed before the route was used.' } });
      expect(streamOf(legacyId)).toEqual(legacyBefore);
      // Amendment 8 K2: a row that changes between the pre-check and the
      // write (here the ledger returns a resolved-non-withdrawn row) is a
      // conflict, never a silent 200.
      const raced = await postJson(isolated.port, path, 'withdraw-token', { title: 'A racing merge question?', detail: 'evidence', decision });
      const racedId = (raced.body as { id: string }).id;
      const racedRow = isolated.api.getNotification(racedId)!;
      const spy = vi.spyOn(isolated.api, 'withdrawOwnerProposal').mockReturnValueOnce({
        ...racedRow,
        resolvedAt: '2026-11-29T00:00:00.000Z',
        resolvedBy: 'gru',
      });
      try {
        expect(await postJson(isolated.port, `/api/notifications/${racedId}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'The condition healed.' }))
          .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'not_open' } });
      } finally {
        spy.mockRestore();
      }
      // U1: either recorded field alone is an owner decision. A partial row
      // must not be closable by the withdrawal route.
      const db = (isolated.api as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
      const optionOnly = await postJson(isolated.port, path, 'withdraw-token', { title: 'An option-only question?', detail: 'evidence', decision });
      const optionOnlyId = (optionOnly.body as { id: string }).id;
      db.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(optionOnlyId);
      expect(await postJson(isolated.port, `/api/notifications/${optionOnlyId}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'stale' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_recorded' } });
      const timeOnly = await postJson(isolated.port, path, 'withdraw-token', { title: 'A time-only question?', detail: 'evidence', decision });
      const timeOnlyId = (timeOnly.body as { id: string }).id;
      db.prepare("UPDATE notifications SET decided_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(timeOnlyId);
      expect(await postJson(isolated.port, `/api/notifications/${timeOnlyId}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'stale' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_recorded' } });
      // A decided card is refused, open or already resolved through /disposition.
      const openDecided = await postJson(isolated.port, path, 'withdraw-token', { title: 'Another merge question?', detail: 'evidence', decision });
      const openDecidedId = (openDecided.body as { id: string }).id;
      await postJson(isolated.port, `/api/notifications/${openDecidedId}/decision`, 'withdraw-token', {
        optionId: 'approve', by: 'web', expectedDecision: decision,
      });
      expect(await postJson(isolated.port, `/api/notifications/${openDecidedId}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_recorded' } });
      const resolvedDecided = await postJson(isolated.port, path, 'withdraw-token', { title: 'A third merge question?', detail: 'evidence', decision });
      const resolvedDecidedId = (resolvedDecided.body as { id: string }).id;
      await postJson(isolated.port, `/api/notifications/${resolvedDecidedId}/decision`, 'withdraw-token', {
        optionId: 'approve', by: 'web', expectedDecision: decision,
      });
      isolated.api.resolveOwnerDecision(resolvedDecidedId, 'Executed the approved work', { credential: 'internal', declaredActor: null });
      expect(await postJson(isolated.port, `/api/notifications/${resolvedDecidedId}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_recorded' } });
      // A Gru escalation another producer already resolved without a decision
      // is not re-closed by the route.
      const resolvedElsewhere = isolated.api.recordNotification({
        id: 'resolved-elsewhere', kind: 'gru.owner-escalation', routing: 'needs-owner',
        severity: 'error', title: 'Resolved elsewhere', detail: 'evidence',
      });
      isolated.api.resolveNotificationById(resolvedElsewhere.id, 'producer');
      expect(await postJson(isolated.port, `/api/notifications/${resolvedElsewhere.id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'job-123 healed' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'not_open' } });
      // A producer-withdrawable kind that is outside this route is refused at
      // the HTTP boundary; the pre-existing in-process path still works.
      const disk = isolated.notifications.post({
        kind: 'disk.reclaim-proposal', routing: 'needs-owner', severity: 'error',
        title: 'Free disk space?', detail: 'reclaim evidence', decision,
      });
      expect(await postJson(isolated.port, `/api/notifications/${disk.id}/withdraw`, 'withdraw-token', { by: 'gru', reason: 'The disk is under budget again.' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'not_withdrawable' } });
      expect(isolated.api.withdrawOwnerProposal(disk.id, 'The disk is under budget again.')).toMatchObject({
        resolvedBy: 'producer-withdrawn',
        resolutionDetail: 'The disk is under budget again.',
      });
    } finally {
      await isolated.close();
    }
  });

  it('takes a withdrawal declared by gru and nobody else, and logs it only once the card has passed its checks', async () => {
    const withdrawalLogs: Record<string, unknown>[] = [];
    const isolated = await boot('withdraw-actor-token', { log: (_level, msg, fields) => { if (msg === 'notification withdrawal') withdrawalLogs.push({ ...fields }); } });
    try {
      const created = await postJson(isolated.port, '/api/notifications/needs-owner', 'withdraw-actor-token', {
        title: 'Retract the merge question?', detail: 'evidence', decision: ownerMergeDecision(),
      });
      const id = (created.body as { id: string }).id;
      const before = isolated.api.getNotification(id);
      for (const by of ['observer', 'owner', 'silas', 'Gru', 'gru-2']) {
        expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-actor-token', { by, reason: 'The condition healed.' }), by)
          .toMatchObject({ status: 400, body: { error: 'bad_request', detail: expect.stringContaining('declare "gru"') } });
      }
      expect(isolated.api.getNotification(id)).toEqual(before);
      // A card that is missing or refused is never logged as a withdrawal.
      expect((await postJson(isolated.port, '/api/notifications/does-not-exist/withdraw', 'withdraw-actor-token', { by: 'gru', reason: 'The condition healed.' })).status).toBe(404);
      const other = isolated.api.recordNotification({ id: 'other-actor-card', kind: 'supervision.loop-stall', routing: 'needs-owner', severity: 'error', title: 'A machine stop reached the owner surface' });
      expect((await postJson(isolated.port, `/api/notifications/${other.id}/withdraw`, 'withdraw-actor-token', { by: 'gru', reason: 'The condition healed.' })).status).toBe(409);
      expect(withdrawalLogs).toEqual([]);
      expect((await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-actor-token', { by: 'gru', reason: 'The condition healed.' })).status).toBe(200);
      expect(withdrawalLogs).toEqual([{ id, by: 'gru', outcome: 'withdrawn' }]);
    } finally {
      await isolated.close();
    }
  });

  it('refuses to withdraw a card the owner already acknowledged, and leaves its closing record as it is', async () => {
    const isolated = await boot('withdraw-acked-token');
    try {
      // An escalation written before typed decisions were required is the one
      // shape of this kind the owner can acknowledge.
      const row = isolated.api.recordNotification({
        id: 'owner-escalation:acked-legacy', kind: 'gru.owner-escalation', routing: 'needs-owner',
        severity: 'error', title: 'An older question', detail: 'evidence',
      });
      expect((await postJson(isolated.port, `/api/notifications/${row.id}/ack`, 'withdraw-acked-token', { by: 'web' })).status).toBe(200);
      const before = isolated.api.getNotification(row.id);
      expect(before).toMatchObject({ routing: 'needs-owner', ackedBy: 'web', decidedAt: null, decidedOption: null, resolvedAt: null });
      expect(await postJson(isolated.port, `/api/notifications/${row.id}/withdraw`, 'withdraw-acked-token', { by: 'gru', reason: 'The condition healed.' }))
        .toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'acknowledged' } });
      expect(isolated.api.getNotification(row.id)).toEqual(before);
      expect(isolated.api.listEventsAfter(0, { kinds: ['notification.resolved'] })
        .filter((event) => (event.payload as { id?: string }).id === row.id)).toEqual([]);
    } finally {
      await isolated.close();
    }
  });

  it('a withdrawn escalation does not swallow a later re-post under the same idempotency key', async () => {
    const isolated = await boot('withdraw-replay-token');
    try {
      const path = '/api/notifications/needs-owner';
      const decision = ownerMergeDecision();
      const body = { title: 'Retry after withdrawal?', detail: 'evidence', idempotencyKey: 'withdrawn-key', decision };
      const first = await postJson(isolated.port, path, 'withdraw-replay-token', body);
      expect(first.status).toBe(201);
      const id = (first.body as { id: string }).id;
      expect(isolated.api.countPendingNeedsOwner()).toBe(1);
      expect(await postJson(isolated.port, `/api/notifications/${id}/withdraw`, 'withdraw-replay-token', {
        by: 'gru', reason: 'The condition healed before the owner answered.',
      })).toMatchObject({ status: 200, body: { id, resolvedBy: 'producer-withdrawn' } });
      expect(isolated.api.countPendingNeedsOwner()).toBe(0);
      // U1: the same key, same content is a typed refusal naming the
      // withdrawal and the new-key path, never a silent 200.
      const replay = await postJson(isolated.port, path, 'withdraw-replay-token', body);
      expect(replay).toMatchObject({
        status: 409,
        body: { error: 'idempotency_conflict', code: 'withdrawn' },
      });
      expect((replay.body as { detail: string }).detail).toContain('re-post with a new key');
      expect(isolated.api.countPendingNeedsOwner()).toBe(0);
      // A withdrawn legacy row answers the same withdrawn code (the docs say so).
      const legacy = isolated.api.recordNotification({
        id: 'owner-escalation:legacy-withdrawn', kind: 'gru.owner-escalation', routing: 'needs-owner',
        severity: 'error', title: 'Legacy retraction', detail: 'evidence',
      });
      isolated.api.withdrawOwnerProposal(legacy.id, 'The condition healed.');
      const legacyReplay = await postJson(isolated.port, path, 'withdraw-replay-token', {
        title: 'Legacy retraction', detail: 'evidence', idempotencyKey: 'legacy-withdrawn', decision,
      });
      expect(legacyReplay).toMatchObject({ status: 409, body: { error: 'idempotency_conflict', code: 'withdrawn' } });
      // The documented remedy is the route's actual remedy.
      const boardDoc = readFileSync(join(import.meta.dirname, '..', 'docs', 'BOARD.md'), 'utf-8').replace(/\s+/gu, ' ');
      expect(boardDoc).toContain('code: "withdrawn"');
      expect(boardDoc).toContain('re-post with a new key');
      // A new key is a new question, and the owner is asked again.
      const fresh = await postJson(isolated.port, path, 'withdraw-replay-token', { ...body, idempotencyKey: 'withdrawn-key-2' });
      expect(fresh.status).toBe(201);
      expect((fresh.body as { id: string }).id).not.toBe(id);
      expect(isolated.api.countPendingNeedsOwner()).toBe(1);
    } finally {
      await isolated.close();
    }
  });

  it('needs-owner escalation retries with the same idempotency key yield one row; distinct escalations stay distinct (#100)', async () => {
    const { api, port } = harness;
    const path = '/api/notifications/needs-owner';
    const count = () => api.listNotifications({ limit: 500 }).filter((n) => n.kind === 'gru.owner-escalation').length;
    const start = count();
    const decision = ownerMergeDecision();
    const body = { title: 'Retry call', detail: 'Approve merge', idempotencyKey: 'esc-1', decision };
    const first = await postJson(port, path, 'board-test-token', body);
    const retry = await postJson(port, path, 'board-test-token', body);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect((retry.body as { id: string }).id).toBe((first.body as { id: string }).id);
    expect(count()).toBe(start + 1);
    // Same key, changed request: refused, the recorded one is never overwritten.
    const changed = await postJson(port, path, 'board-test-token', { ...body, detail: 'Different decision' });
    expect(changed.status).toBe(409);
    expect(count()).toBe(start + 1);
    // Same key and text but a changed typed decision is also a different escalation.
    const changedDecision = await postJson(port, path, 'board-test-token', { ...body, decision: { ...decision, recommendation: 'Do not approve it.' } });
    expect(changedDecision.status).toBe(409);
    expect(count()).toBe(start + 1);
    // A different key is a genuinely new decision, even with identical text.
    const other = await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'esc-2' });
    expect(other.status).toBe(201);
    expect((other.body as { id: string }).id).not.toBe((first.body as { id: string }).id);
    // No key: every valid request is its own row (unchanged behavior).
    const a = await postJson(port, path, 'board-test-token', { title: 'No key', detail: 'same', decision });
    const b = await postJson(port, path, 'board-test-token', { title: 'No key', detail: 'same', decision });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((a.body as { id: string }).id).not.toBe((b.body as { id: string }).id);
    expect(count()).toBe(start + 4);
    // Malformed keys fail loud.
    for (const key of ['', 'has space', 'x'.repeat(129), 7]) {
      expect((await postJson(port, path, 'board-test-token', { title: 't', detail: 'd', decision, idempotencyKey: key })).status).toBe(400);
    }
    expect(count()).toBe(start + 4);
  });

  it('an identical replay onto a pre-upgrade bare owner row upgrades it in place; a closed legacy row is a typed conflict (#395)', async () => {
    const { api, port } = harness;
    const path = '/api/notifications/needs-owner';
    const decision = ownerMergeDecision();
    // A row written before typed decisions were required: decision null.
    const legacy = (key: string) => api.recordNotification({
      id: `owner-escalation:${key}`, kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error',
      title: 'Legacy call', detail: 'Approve merge',
    });
    const count = () => api.listNotifications({ limit: 500 }).filter((n) => n.kind === 'gru.owner-escalation').length;
    expect(legacy('legacy-open').decision).toBeNull();
    const start = count();
    const body = { title: 'Legacy call', detail: 'Approve merge', idempotencyKey: 'legacy-open', decision };
    const adopted = await postJson(port, path, 'board-test-token', body);
    expect(adopted).toMatchObject({ status: 200, body: { id: 'owner-escalation:legacy-open', decision: { question: 'Approve the external merge?' } } });
    expect(api.getNotification('owner-escalation:legacy-open')?.decision?.options.map((option) => option.id)).toEqual(['approve', 'keep']);
    expect(count()).toBe(start); // the ONE existing item, never a second
    expect(api.listEventsAfter(0, { kinds: ['notification.decision-adopted'] })).toMatchObject([
      { payload: { id: 'owner-escalation:legacy-open', credential: 'shared-bearer', declaredActor: null, option_ids: ['approve', 'keep'] } },
    ]);
    // The adopted row now replays like any typed escalation.
    expect((await postJson(port, path, 'board-test-token', body)).status).toBe(200);
    expect((await postJson(port, path, 'board-test-token', { ...body, decision: { ...decision, recommendation: 'Do not.' } })).status).toBe(409);
    expect(api.listEventsAfter(0, { kinds: ['notification.decision-adopted'] })).toHaveLength(1);
    // Changed text onto a legacy row is still a different escalation.
    legacy('legacy-changed');
    expect((await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-changed', detail: 'Other' })).status).toBe(409);
    expect(api.getNotification('owner-escalation:legacy-changed')?.decision).toBeNull();
    // A legacy row the owner already closed cannot have a decision attached.
    legacy('legacy-acked');
    api.ackNotification('owner-escalation:legacy-acked', 'web');
    expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-acked' })).toMatchObject({
      status: 409,
      body: { error: 'idempotency_conflict', code: 'legacy_closed' },
    });
    expect(api.getNotification('owner-escalation:legacy-acked')?.decision).toBeNull();
    // A STORED decision that merely fails to parse is never legacy: it is
    // refused, and its bytes are kept.
    legacy('legacy-corrupt');
    const db = (api as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown } } }).db;
    db.prepare('UPDATE notifications SET decision_json = ? WHERE id = ?').run('{corrupt', 'owner-escalation:legacy-corrupt');
    expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-corrupt' })).toMatchObject({
      status: 409,
      body: { error: 'idempotency_conflict', code: 'decision_present' },
    });
    expect(db.prepare('SELECT decision_json FROM notifications WHERE id = ?').get('owner-escalation:legacy-corrupt')).toEqual({ decision_json: '{corrupt' });
    // A legacy row with a recorded choice is never re-decided by adoption.
    legacy('legacy-decided');
    db.prepare('UPDATE notifications SET decided_option = ? WHERE id = ?').run('approve', 'owner-escalation:legacy-decided');
    expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-decided' })).toMatchObject({
      status: 409, body: { code: 'decision_present' },
    });
    expect(api.getNotification('owner-escalation:legacy-decided')?.decision).toBeNull();
    // A legacy row with only the recorded time is also decided.
    legacy('legacy-decided-time');
    db.prepare("UPDATE notifications SET decided_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run('owner-escalation:legacy-decided-time');
    expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-decided-time' })).toMatchObject({
      status: 409, body: { code: 'decision_present' },
    });
    // A RESOLVED (not just acked) legacy row is closed too.
    legacy('legacy-resolved');
    api.resolveNotificationById('owner-escalation:legacy-resolved', 'fixture: closed before the upgrade');
    expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-resolved' })).toMatchObject({
      status: 409, body: { code: 'legacy_closed' },
    });
    // A row that vanished before adoption is a 404, never a 200 with no body.
    legacy('legacy-vanished');
    const adopt = vi.spyOn(NotificationCenter.prototype, 'adoptLegacyDecision').mockReturnValueOnce(null);
    try {
      expect(await postJson(port, path, 'board-test-token', { ...body, idempotencyKey: 'legacy-vanished' })).toMatchObject({ status: 404, body: { error: 'not_found' } });
    } finally {
      adopt.mockRestore();
    }
  });

  it('the removed Jev status and recheck routes answer 404, like any unknown route', async () => {
    expect(await getJson(harness.port, '/api/decisions/status', 'board-test-token')).toEqual({
      status: 404,
      body: { error: 'not_found', path: '/api/decisions/status' },
    });
    expect(await postJson(harness.port, '/api/decisions/recheck', 'board-test-token', {})).toEqual({
      status: 404,
      body: { error: 'not_found', path: '/api/decisions/recheck' },
    });
  });

  it('the write API creates jobs/rounds/agents and validates status transitions', async () => {
    const created = await postJson(harness.port, '/api/jobs', 'board-test-token', {
      id: 'api-job',
      repo: 'demo-repo',
      title: 'API-created job',
    });
    expect(created.status).toBe(201);
    const round = await postJson(harness.port, '/api/rounds', 'board-test-token', {
      jobId: 'api-job',
    });
    expect(round.status).toBe(201);
    expect((round.body as { lenses: { lens: string }[] }).lenses.length).toBe(9);
    const illegal = await postJson(harness.port, '/api/jobs/api-job/status', 'board-test-token', {
      status: 'merged',
    });
    expect(illegal.status).toBe(400); // dispatched → merged is illegal
    const legal = await postJson(harness.port, '/api/jobs/api-job/status', 'board-test-token', {
      status: 'working',
    });
    expect(legal.status).toBe(200);
    expect((legal.body as { status: string }).status).toBe('working');
    // The write answers with the whole job record: the shared read is narrow,
    // the response takes the explicit full read, so no field disappears.
    expect(legal.body).toHaveProperty('briefing');
    const snapshot = (await getJson(harness.port, '/api/board', 'board-test-token')).body as {
      repos: { name: string; jobs: { id: string }[] }[];
    };
    expect(snapshot.repos.find((r) => r.name === 'demo-repo')?.jobs.some((j) => j.id === 'api-job')).toBe(true);
  });

  it('a binned discard is audited end-to-end; auth/malformed/illegal attempts never mutate', async () => {
    const { api, port } = harness;
    for (const state of ['dispatching', 'admitted'] as const) {
      const id = `audit-live-${state}`;
      api.addJob({ id, repo: 'demo-repo', title: `Live directive ${state}` });
      api.setJobStatus(id, 'working');
      const intent = api.beginDirectiveIntent({ jobId: id, directive: 'keep live control', holder: 'fixture', requestId: `live-${state}` }).record;
      if (state === 'admitted') {
        markHistoricalDirectiveFixture(api, intent.requestId);
        const sent = api.appendCustomEvent({ kind: 'silas.directive-sent', jobId: id,
          payload: { request_id: intent.requestId, minion_id: `minion-${state}` } });
        api.recordDirectiveAdmission({ requestId: intent.requestId, minionId: `minion-${state}`, eventSeq: sent.seq });
      }
      const before = api.listJobEvents(id);
      const refused = await postJson(port, `/api/jobs/${id}/status`, 'board-test-token', { status: 'binned' });
      expect(refused.status, state).toBe(400);
      expect((refused.body as { detail: string }).detail, state).toMatch(new RegExp(`live directive request.*${intent.requestId} \\(${state}\\)`, 'u'));
      expect(api.getJob(id)?.status, state).toBe('working');
      expect(api.getDirective(intent.requestId)?.state, state).toBe(state);
      expect(api.listJobEvents(id), state).toEqual(before);
    }
    api.addJob({ id: 'audit-binned', repo: 'demo-repo', title: 'Audit the discard' });
    const eventsBefore = api.listJobEvents('audit-binned').length;
    // A caller-provided `by` is NOT authentication.
    const unauth = await postJson(port, '/api/jobs/audit-binned/status', null, { status: 'binned', by: 'gru' });
    expect(unauth.status).toBe(401);
    expect(api.getJob('audit-binned')?.status).toBe('dispatched');
    expect(api.listJobEvents('audit-binned').length).toBe(eventsBefore);

    const malformed = await postJson(port, '/api/jobs/audit-binned/status', 'board-test-token', { status: 'discarded' });
    expect(malformed.status).toBe(400);
    expect(api.getJob('audit-binned')?.status).toBe('dispatched');
    expect(api.listJobEvents('audit-binned').length).toBe(eventsBefore);

    const legal = await postJson(port, '/api/jobs/audit-binned/status', 'board-test-token', { status: 'binned' });
    expect(legal.status).toBe(200);
    expect((legal.body as { status: string }).status).toBe('binned');
    // The ordinary audit event preserves the truthful prior status.
    expect(api.latestJobEvent('audit-binned', 'job.status')?.payload).toEqual({ from: 'dispatched', to: 'binned' });
    // A repeated identical write is an idempotent 200 no-op (no event).
    const rebinEvents = api.listJobEvents('audit-binned').length;
    const rebin = await postJson(port, '/api/jobs/audit-binned/status', 'board-test-token', { status: 'binned' });
    expect(rebin.status).toBe(200);
    expect(api.listJobEvents('audit-binned').length).toBe(rebinEvents);

    // Terminal: no resumption, and a closed merged lane refuses binning.
    const resume = await postJson(port, '/api/jobs/audit-binned/status', 'board-test-token', { status: 'working' });
    expect(resume.status).toBe(400);
    expect((resume.body as { detail: string }).detail).toMatch(/illegal transition binned → working/u);
    expect(api.getJob('audit-binned')?.status).toBe('binned');
    api.addJob({ id: 'audit-merged', repo: 'demo-repo', title: 'Already merged' });
    api.setJobStatus('audit-merged', 'working');
    api.setJobStatus('audit-merged', 'in-review');
    api.setJobStatus('audit-merged', 'merged');
    const refuse = await postJson(port, '/api/jobs/audit-merged/status', 'board-test-token', { status: 'binned' });
    expect(refuse.status).toBe(400);
    expect((refuse.body as { detail: string }).detail).toMatch(/illegal transition merged → binned/u);
    expect(api.getJob('audit-merged')?.status).toBe('merged');

    // The board snapshot carries the discarded lane as a closed receipt.
    const snapshot = (await getJson(port, '/api/board', 'board-test-token')).body as {
      repos: { name: string; jobs: { id: string; status: string; prState: string | null }[] }[];
    };
    const row = snapshot.repos.flatMap((repo) => repo.jobs).find((job) => job.id === 'audit-binned');
    expect(row?.status).toBe('binned');
    expect(row?.prState).toBeNull();
  });

  it('a terminal status write never closes over a live directive: done is refused by name, merged is an observed fact', async () => {
    const { api, port } = harness;
    for (const state of ['dispatching', 'admitted'] as const) {
      const id = `done-live-${state}`;
      api.addJob({ id, repo: 'demo-repo', title: `Live directive ${state}` });
      api.setJobStatus(id, 'working');
      const intent = api.beginDirectiveIntent({ jobId: id, directive: 'keep live control', holder: 'fixture', requestId: `done-${state}` }).record;
      if (state === 'admitted') {
        markHistoricalDirectiveFixture(api, intent.requestId);
        const sent = api.appendCustomEvent({ kind: 'silas.directive-sent', jobId: id,
          payload: { request_id: intent.requestId, minion_id: `minion-${state}` } });
        api.recordDirectiveAdmission({ requestId: intent.requestId, minionId: `minion-${state}`, eventSeq: sent.seq });
      }
      const before = api.listJobEvents(id);
      const refused = await postJson(port, `/api/jobs/${id}/status`, 'board-test-token', { status: 'done' });
      expect(refused.status, state).toBe(400);
      expect((refused.body as { detail: string }).detail, state).toContain(`live directive request(s): ${intent.requestId} (${state})`);
      expect(api.getJob(id)?.status, state).toBe('working');
      expect(api.listJobEvents(id), state).toEqual(before);
      // A merge happened whatever the ledger says: it is recorded, and the
      // request stays live for its reconcilers.
      expect((await postJson(port, `/api/jobs/${id}/status`, 'board-test-token', { status: 'in-review' })).status, state).toBe(200);
      const merged = await postJson(port, `/api/jobs/${id}/status`, 'board-test-token', { status: 'merged' });
      expect(merged.status, state).toBe(200);
      expect((merged.body as { status: string }).status, state).toBe('merged');
      expect(api.getDirective(intent.requestId)?.state, state).toBe(state);
    }
  });

  it('Gru loaded action bins a named abandoned heist through auth with truthful history and no revival', async () => {
    const { api, port } = harness;
    const prompt = ROLE_DEFINITIONS.gru.systemPrompt;
    expect(ROLE_DEFINITIONS.gru.tools).toContain('bash');
    // This test reads the actual shipped Gru prompt, extracts its action,
    // then executes that path against the real HTTP write surface (never a
    // live instance). A status enum or operator-only manual cannot pass.
    const action = prompt.match(/authenticated `POST (\/api\/jobs\/<job-id>\/status)` with JSON `(\{ "status": "binned" \})`/u);
    expect(action, 'Gru must be taught the precise authenticated discard action').not.toBeNull();
    if (action === null) return;
    expect(prompt).toContain('Do not automatically bin');
    expect(prompt).toContain('live worker');
    const jobId = 'gru-bin-heist';
    const path = action[1]!.replace('<job-id>', jobId);
    const body = JSON.parse(action[2]!) as { status: string };
    const liveId = 'gru-bin-live';
    const livePath = action[1]!.replace('<job-id>', liveId);
    api.addJob({ id: liveId, repo: 'demo-repo', title: 'Still running' });
    api.setJobStatus(liveId, 'working');
    api.registerAgent({ id: 'live-gru-worker', role: 'minion', jobId: liveId });
    api.setAgentState('live-gru-worker', 'streaming');
    const liveBefore = api.listJobEvents(liveId);
    const refused = await postJson(port, livePath, 'board-test-token', body);
    expect(refused.status).toBe(400);
    expect((refused.body as { detail: string }).detail).toMatch(/live work|open worker/u);
    expect(api.getJob(liveId)?.status).toBe('working');
    expect(api.listJobEvents(liveId)).toEqual(liveBefore);
    api.setAgentState('live-gru-worker', 'idle');
    expect((await postJson(port, livePath, 'board-test-token', body)).status).toBe(200);

    api.addJob({ id: jobId, repo: 'demo-repo', title: 'Discarded by Gru' });
    api.setJobStatus(jobId, 'working');
    api.setJobStatus(jobId, 'blocked');
    const before = api.listJobEvents(jobId);
    expect(api.listObligations({ jobId }).some((row) => row.state === 'open')).toBe(true);
    expect((await postJson(port, path, null, body)).status).toBe(401);
    expect(api.listJobEvents(jobId)).toEqual(before);
    const accepted = await postJson(port, path, 'board-test-token', body);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ id: jobId, status: 'binned' });
    const after = api.listJobEvents(jobId);
    expect(after.slice(-before.length)).toEqual(before);
    expect(after.filter((event) => event.kind === 'job.status' &&
      (event.payload as { to?: string }).to === 'binned'))
      .toHaveLength(1);
    expect(api.latestJobEvent(jobId, 'job.status')?.payload).toEqual({ from: 'blocked', to: 'binned' });
    expect(api.listObligations({ jobId }).every((row) => row.state === 'closed')).toBe(true);
    expect(api.listObligations({ jobId }).some((row) =>
      row.settlement?.kind === 'job-terminal' && row.settlement.jobStatus === 'binned')).toBe(true);
    expect((await postJson(port, path, 'board-test-token', { status: 'working' })).status).toBe(400);
    expect(api.getJob(jobId)?.status).toBe('binned');
    expect(api.listJobEvents(jobId)).toEqual(after);
  });

  it('Gru bin refuses pending review and unsettled verification with no partial status or debt mutation', async () => {
    const { api, port } = harness;
    for (const [id, kind] of [
      ['gru-bin-round', 'round'],
      ['gru-bin-verify', 'verification'],
    ] as const) {
      api.addJob({ id, repo: 'demo-repo', title: 'Active producer' });
      api.setJobStatus(id, 'working');
      api.setJobStatus(id, 'blocked');
      if (kind === 'round') api.addRound({ jobId: id });
      else api.appendCustomEvent({ kind: 'verification.started', jobId: id, payload: { run_id: 'ongoing' } });
      const beforeEvents = api.listJobEvents(id);
      const beforeDebts = api.listObligations({ jobId: id });
      const refusal = await postJson(port, `/api/jobs/${id}/status`, 'board-test-token', { status: 'binned' });
      expect(refusal.status, kind).toBe(400);
      expect((refusal.body as { detail: string }).detail, kind)
        .toMatch(kind === 'round' ? /live review round/u : /unsettled verification/u);
      expect(api.getJob(id)?.status).toBe('blocked');
      expect(api.listJobEvents(id)).toEqual(beforeEvents);
      expect(api.listObligations({ jobId: id })).toEqual(beforeDebts);
    }
  });

  it('closeout endpoint: auth, malformed bodies, missing jobs and guard refusals fail loud without changes', async () => {
    const { api, port } = harness;
    const head = '3c44e87e2e9e64cbc3301d7806540df6273438e6';
    const prUrl = 'https://github.com/acme/gru-command/pull/165';
    const validBody = {
      expected_status: 'parked',
      expected_pr_url: prUrl,
      provider: { provider: 'github', state: 'closed', merged: false, head_sha: head, closed_at: '2026-10-05T05:06:52Z' },
      reason: 'owner-authorized administrative closeout (j-1115)',
    };
    expect((await postJson(port, '/api/jobs/x/closeout', null, validBody)).status).toBe(401);
    expect((await postJson(port, '/api/jobs/x/closeout', 'wrong-token', validBody)).status).toBe(401);
    for (const body of [
      {},
      { ...validBody, expected_status: 'working' },
      { ...validBody, provider: { ...validBody.provider, state: 'open' } },
      { ...validBody, provider: { ...validBody.provider, merged: true } },
      { ...validBody, provider: { ...validBody.provider, head_sha: 'nope' } },
      { ...validBody, provider: { ...validBody.provider, closed_at: 'not-a-time' } },
      { ...validBody, provider: { ...validBody.provider, closed_at: '' } },
      { ...validBody, expected_pr_url: '' },
      { ...validBody, expected_pr_url: 'not-a-url' },
      { ...validBody, reason: '' },
    ]) {
      const bad = await postJson(port, '/api/jobs/x/closeout', 'board-test-token', body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
    }
    // A literal JSON null body is a named 400, never a raw TypeError detail.
    const nullBody = await postJson(port, '/api/jobs/x/closeout', 'board-test-token', null);
    expect(nullBody.status).toBe(400);
    expect((nullBody.body as { detail: string }).detail).toContain('JSON object');
    expect((await postJson(port, '/api/jobs/ghost/closeout', 'board-test-token', validBody)).status).toBe(404);

    // A parked lane whose recorded provider observation is still OPEN is
    // refused with the typed code — and nothing changes.
    api.addJob({ id: 'open-pr-http', repo: 'demo-repo', title: 'Open PR' });
    api.setJobStatus('open-pr-http', 'working');
    api.setJobPr('open-pr-http', prUrl);
    api.setJobStatus('open-pr-http', 'in-review');
    api.setJobStatus('open-pr-http', 'parked');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'open-pr-http',
      payload: branchStatePayload(
        { jobId: 'open-pr-http', repo: { host: 'github.com', owner: 'acme', repo: 'gru-command' }, branch: 'gru/open-pr-http', prNumber: 165, prUrl },
        { sha: head, merged: false, prOpen: true, mergeableState: 'dirty', ci: null, prNumber: 165, prUrl, mergeCommitSha: null },
      ),
    });
    const refused = await postJson(port, '/api/jobs/open-pr-http/closeout', 'board-test-token', validBody);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'closeout_refused', code: 'pr-open' });
    expect(api.getJob('open-pr-http')?.status).toBe('parked');
    expect(api.latestJobEvent('open-pr-http', 'job.admin-closeout')).toBeNull();

    // Target-identity refusals ride the same typed 409 mapping: the request
    // names a different PR than the registered / recorded target.
    api.addJob({ id: 'target-http', repo: 'demo-repo', title: 'Target' });
    api.setJobStatus('target-http', 'working');
    api.setJobPr('target-http', prUrl);
    api.setJobStatus('target-http', 'in-review');
    api.setJobStatus('target-http', 'parked');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'target-http',
      payload: branchStatePayload(
        { jobId: 'target-http', repo: { host: 'github.com', owner: 'acme', repo: 'gru-command' }, branch: 'gru/target-http', prNumber: 165, prUrl },
        { sha: head, merged: false, prOpen: false, mergeableState: 'dirty', ci: null, prNumber: 165, prUrl, mergeCommitSha: null },
      ),
    });
    const mismatch = await postJson(port, '/api/jobs/target-http/closeout', 'board-test-token', {
      ...validBody,
      expected_pr_url: 'https://github.com/acme/gru-command/pull/999',
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body).toMatchObject({ error: 'closeout_refused', code: 'target-mismatch' });
    expect(api.getJob('target-http')?.status).toBe('parked');

    // A refusal message that happens to contain the transcript sentinel
    // still maps to the typed 409, never the transcript 404.
    const sentinel = await postJson(port, '/api/jobs/target-http/closeout', 'board-test-token', {
      ...validBody,
      expected_pr_url: 'https://github.com/acme/gru-command/transcript unreadable/pull/165',
    });
    expect(sentinel.status).toBe(409);
    expect(sentinel.body).toMatchObject({ error: 'closeout_refused', code: 'target-mismatch' });

    // Live work rides the same typed 409 mapping.
    api.addJob({ id: 'live-http', repo: 'demo-repo', title: 'Live' });
    api.setJobStatus('live-http', 'working');
    api.setJobPr('live-http', prUrl);
    api.setJobStatus('live-http', 'in-review');
    api.setJobStatus('live-http', 'parked');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'live-http',
      payload: branchStatePayload(
        { jobId: 'live-http', repo: { host: 'github.com', owner: 'acme', repo: 'gru-command' }, branch: 'gru/live-http', prNumber: 165, prUrl },
        { sha: head, merged: false, prOpen: false, mergeableState: 'dirty', ci: null, prNumber: 165, prUrl, mergeCommitSha: null },
      ),
    });
    api.registerAgent({ id: 'live-http-worker', role: 'minion', jobId: 'live-http' });
    api.setAgentState('live-http-worker', 'streaming');
    const liveRefused = await postJson(port, '/api/jobs/live-http/closeout', 'board-test-token', validBody);
    expect(liveRefused.status).toBe(409);
    expect(liveRefused.body).toMatchObject({ error: 'closeout_refused', code: 'live-work' });
  });

  it('closeout endpoint: the guarded success is audited, idempotent, and the board stops presenting the lane as an open PR', async () => {
    const { api, port } = harness;
    const jobId = 'closeout-http';
    const head = '3c44e87e2e9e64cbc3301d7806540df6273438e6';
    const prUrl = 'https://github.com/acme/gru-command/pull/178';
    api.addJob({ id: jobId, repo: 'demo-repo', title: 'Closeout HTTP', briefing: 'the administrative closeout briefing' });
    api.setJobStatus(jobId, 'working');
    api.setJobPr(jobId, prUrl);
    api.setJobStatus(jobId, 'in-review');
    api.setJobStatus(jobId, 'parked');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId,
      payload: branchStatePayload(
        { jobId, repo: { host: 'github.com', owner: 'acme', repo: 'gru-command' }, branch: `gru/${jobId}`, prNumber: 178, prUrl },
        { sha: head, merged: false, prOpen: false, mergeableState: 'dirty', ci: null, prNumber: 178, prUrl, mergeCommitSha: null },
      ),
    });
    const body = {
      expected_status: 'parked',
      expected_pr_url: prUrl,
      provider: { provider: 'github', state: 'closed', merged: false, head_sha: head, closed_at: '2026-10-05T05:06:52Z' },
      reason: 'owner-authorized administrative closeout (j-1115)',
    };
    // The previous refusal is preserved at the HTTP boundary.
    const illegal = await postJson(port, `/api/jobs/${jobId}/status`, 'board-test-token', { status: 'done' });
    expect(illegal.status).toBe(400);
    expect((illegal.body as { detail: string }).detail).toContain('illegal transition parked → done');

    const accepted = await postJson(port, `/api/jobs/${jobId}/closeout`, 'board-test-token', body);
    expect(accepted.status).toBe(200);
    const acceptedBody = accepted.body as { job: { status: string }; event: { kind: string; seq: number }; idempotent: boolean };
    expect(acceptedBody.job.status).toBe('done');
    // The write answers with the whole job record, as it always has.
    expect(accepted.body).toMatchObject({ job: { id: jobId, briefing: 'the administrative closeout briefing' } });
    expect(acceptedBody.event.kind).toBe('job.admin-closeout');
    expect(acceptedBody.idempotent).toBe(false);

    const replay = await postJson(port, `/api/jobs/${jobId}/closeout`, 'board-test-token', body);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ idempotent: true, event: { seq: acceptedBody.event.seq }, job: { status: 'done', briefing: 'the administrative closeout briefing' } });
    expect(api.listJobEventsByKinds(jobId, ['job.admin-closeout'])).toHaveLength(1);

    // A changed request against the closed lane is the typed 409.
    const changed = await postJson(port, `/api/jobs/${jobId}/closeout`, 'board-test-token', { ...body, reason: 'a different request' });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ error: 'closeout_refused', code: 'already-closed' });
    expect(api.listJobEventsByKinds(jobId, ['job.admin-closeout'])).toHaveLength(1);

    const snapshot = (await getJson(port, '/api/board', 'board-test-token')).body as {
      repos: { jobs: { id: string; status: string; prUrl: string | null; prState: string | null }[] }[];
    };
    const job = snapshot.repos.flatMap((repo) => repo.jobs).find((candidate) => candidate.id === jobId);
    expect(job).toMatchObject({ status: 'done', prUrl, prState: null });

    // An omitted closed_at is a valid closeout: the audit records null.
    const noClosedAt = 'closeout-http-no-closed-at';
    api.addJob({ id: noClosedAt, repo: 'demo-repo', title: 'Closeout without closed_at' });
    api.setJobStatus(noClosedAt, 'working');
    api.setJobPr(noClosedAt, prUrl);
    api.setJobStatus(noClosedAt, 'in-review');
    api.setJobStatus(noClosedAt, 'parked');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: noClosedAt,
      payload: branchStatePayload(
        { jobId: noClosedAt, repo: { host: 'github.com', owner: 'acme', repo: 'gru-command' }, branch: `gru/${noClosedAt}`, prNumber: 178, prUrl },
        { sha: head, merged: false, prOpen: false, mergeableState: 'dirty', ci: null, prNumber: 178, prUrl, mergeCommitSha: null },
      ),
    });
    const { closed_at: _omitted, ...providerWithoutClosedAt } = body.provider;
    const noClosed = await postJson(port, `/api/jobs/${noClosedAt}/closeout`, 'board-test-token', { ...body, provider: providerWithoutClosedAt });
    expect(noClosed.status).toBe(200);
    expect(
      (noClosed.body as { event: { payload: { provider: { closed_at: unknown } } } }).event.payload.provider.closed_at,
    ).toBeNull();
  });

  it('authenticated round creation refuses binned jobs without creating an event', async () => {
    const jobId = 'binned-round-http';
    harness.api.addJob({ id: jobId, repo: 'demo-repo', title: 'Discarded review' });
    harness.api.setJobStatus(jobId, 'binned');
    const before = harness.api.listJobEvents(jobId);
    const refused = await postJson(harness.port, '/api/rounds', 'board-test-token', { jobId });
    expect(refused.status).toBe(400);
    expect(harness.api.listRounds(jobId)).toEqual([]);
    expect(harness.api.listJobEvents(jobId)).toEqual(before);
  });

  it('write endpoints reject bad bodies and missing entities', async () => {
    const badBody = await postJson(harness.port, '/api/jobs', 'board-test-token', { id: 'x' });
    expect(badBody.status).toBe(400);
    const missing = await postJson(harness.port, '/api/rounds', 'board-test-token', { jobId: 'ghost' });
    expect(missing.status).toBe(404);
    const unauth = await postJson(harness.port, '/api/jobs', null, { id: 'y', repo: 'r', title: 't' });
    expect(unauth.status).toBe(401);
  });

  it('the write API validates enum vocabularies (role, agent state, lens outcome)', async () => {
    await postJson(harness.port, '/api/jobs', 'board-test-token', {
      id: 'enum-job',
      repo: 'demo-repo',
      title: 'Enum checks',
    });
    const badRole = await postJson(harness.port, '/api/agents', 'board-test-token', {
      id: 'bad-role',
      role: 'banana',
    });
    expect(badRole.status).toBe(400);
    const goodRole = await postJson(harness.port, '/api/agents', 'board-test-token', {
      id: 'good-role',
      role: 'perkins',
    });
    expect(goodRole.status).toBe(201);
    const badState = await postJson(harness.port, '/api/agents/state', 'board-test-token', {
      id: 'good-role',
      state: 'flying',
    });
    expect(badState.status).toBe(400);
    const goodState = await postJson(harness.port, '/api/agents/state', 'board-test-token', {
      id: 'good-role',
      state: 'streaming',
    });
    expect(goodState.status).toBe(200);
    const round = await postJson(harness.port, '/api/rounds', 'board-test-token', { jobId: 'enum-job' });
    const roundId = (round.body as { id: string }).id;
    const liveOutcome = await postJson(harness.port, '/api/lenses/outcome', 'board-test-token', {
      roundId,
      lens: 'blind',
      state: 'live',
    });
    expect(liveOutcome.status).toBe(400); // live derives from agent events, never posted
    const badLenses = await postJson(harness.port, '/api/rounds', 'board-test-token', {
      jobId: 'enum-job',
      lenses: [],
    });
    expect(badLenses.status).toBe(400); // an explicit empty list is never silently defaulted
    const wrongType = await postJson(harness.port, '/api/jobs', 'board-test-token', {
      id: 'typed',
      repo: 'r',
      title: 't',
      baseBranch: 123,
    });
    expect(wrongType.status).toBe(400); // present-but-wrong-typed fields are never dropped
  });

  it('typed 404s: missing entities AND missing transcript files', async () => {
    const missingJob = await postJson(harness.port, '/api/jobs/ghost/status', 'board-test-token', {
      status: 'working',
    });
    expect(missingJob.status).toBe(404);
    const missingTranscript = await getJson(
      harness.port,
      '/api/transcripts/file?file=nope/missing.jsonl',
      'board-test-token',
    );
    expect(missingTranscript.status).toBe(404);
    const badBefore = await getJson(
      harness.port,
      '/api/transcripts/file?file=x&before=',
      'board-test-token',
    );
    expect(badBefore.status).toBe(400); // empty-string params are rejected, not coerced
  });

  it('unknown /api paths 404; non-API paths fall through to the service (404 here)', async () => {
    const unknown = await getJson(harness.port, '/api/nope', 'board-test-token');
    expect(unknown.status).toBe(404);
    const outside = await getJson(harness.port, '/not-api', 'board-test-token');
    expect(outside.status).toBe(404);
  });

  it('GET /api/transcripts lists session files (empty store → empty list)', async () => {
    const res = await getJson(harness.port, '/api/transcripts', 'board-test-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ transcripts: [] });
  });
});

describe('board server — WS push', () => {
  let harness: Awaited<ReturnType<typeof boot>>;

  beforeAll(async () => {
    harness = await boot('ws-board-token');
  });

  it('G09 contains malformed evidence during auth snapshot push', () => assertSnapshotUnavailable('auth'));
  it('G09 contains malformed evidence during event snapshot push', () => assertSnapshotUnavailable('event'));
  it('F03 object-shaped malformed evidence is contained during auth snapshot push', () => assertSnapshotUnavailable('auth', { pr_url: null, pr_open: 'true', mergeable_state: null, sha: null }));
  it('F03 object-shaped malformed evidence is contained during event snapshot push', () => assertSnapshotUnavailable('event', { pr_url: null, pr_open: 'true', mergeable_state: null, sha: null }));
  async function assertSnapshotUnavailable(boundary: 'auth' | 'event', payload: unknown = []): Promise<void> {
    const isolated = await boot('malformed-ws-token', { heartbeatMs: 0 });
    const client = new BoardClient(isolated.port);
    try {
      const addJob = () => isolated.api.addJob({ id: 'malformed-ws-job', repo: 'r', title: 'invalid evidence' });
      const corrupt = () => isolated.api.appendCustomEvent({ kind: 'github.branch-state', jobId: 'malformed-ws-job', payload });
      const peer = await openBoardPeer(client);
      if (boundary === 'auth') {
        addJob(); corrupt();
        expect(() => peer.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: 'malformed-ws-token' })))).not.toThrow();
      } else {
        client.send({ type: 'auth', token: 'malformed-ws-token' });
        await client.waitFor((frame) => frame.type === 'board', 'initial valid snapshot');
        addJob();
        await client.waitFor(() => client.frames.some((frame) => frame.type === 'board' &&
          (frame.snapshot as { repos: { jobs: { id: string }[] }[] }).repos.some((repo) => repo.jobs.some((job) => job.id === 'malformed-ws-job'))), 'job source push');
        corrupt();
      }
      const previousBoards = client.frames.filter((frame) => frame.type === 'board').length;
      await client.waitFor((frame) => frame.type === 'error', 'unavailable snapshot').catch(() => {});
      expect(client.frames.find((frame) => frame.type === 'error')).toMatchObject({ type: 'error', fatal: false, message: expect.stringContaining('board unavailable') });
      expect(client.frames.filter((frame) => frame.type === 'board')).toHaveLength(previousBoards);
      expect(await client.closed).toBe(1011);
      expect(() => isolated.engine.mailbox.snapshot()).toThrow(/malformed PR evidence/);
      expect((await getJson(isolated.port, '/api/board', 'malformed-ws-token')).status).toBe(503);
      const prUrl = 'https://github.com/org/repo/pull/305';
      isolated.api.setJobPr('malformed-ws-job', prUrl);
      isolated.api.appendCustomEvent({ kind: 'github.branch-state', jobId: 'malformed-ws-job', payload: branchStatePayload(
        { jobId: 'malformed-ws-job', repo: { host: 'github.com', owner: 'org', repo: 'repo' }, branch: 'mailbox', prNumber: 305, prUrl },
        { sha: 'recovered-head', merged: false, prNumber: 305, prUrl, prOpen: true, mergeableState: 'dirty', mergeCommitSha: null, ci: null },
      ) });
      const recovered = new BoardClient(isolated.port);
      try {
        await recovered.open();
        recovered.send({ type: 'auth', token: 'malformed-ws-token' });
        await recovered.waitFor((frame) => frame.type === 'board', 'same-token recovered snapshot');
        const frame = recovered.frames.find((frame) => frame.type === 'board')!;
        expect(frame.snapshot).toMatchObject({ mailbox: { counts: { threads: 1, needsGru: 1 }, items: [{ jobId: 'malformed-ws-job', state: 'needs-gru' }] } });
        expect(recovered.frames.some((frame) => frame.type === 'error')).toBe(false);
        expect((await getJson(isolated.port, '/api/board', 'malformed-ws-token')).status).toBe(200);
      } finally { await recovered.close(); }
    } finally { await client.terminate(); await isolated.close(); }
  }

  it('G09 contains unexpected runtime snapshot errors at auth without fabricating board data', async () => {
    const isolated = await boot('runtime-ws-token', { heartbeatMs: 0 });
    const client = new BoardClient(isolated.port);
    const snapshot = vi.spyOn(isolated.engine, 'snapshot').mockImplementation(() => { throw new Error('snapshot source unavailable'); });
    try {
      const peer = await openBoardPeer(client);
      expect(() => peer.emit('message', Buffer.from(JSON.stringify({ type: 'auth', token: 'runtime-ws-token' })))).not.toThrow();
      await client.waitFor((frame) => frame.type === 'error', 'runtime error').catch(() => {});
      expect(client.frames.find((frame) => frame.type === 'error')).toMatchObject({ fatal: false, message: expect.stringContaining('snapshot source unavailable') });
      expect(client.frames.some((frame) => frame.type === 'board')).toBe(false);
      expect(await client.closed).toBe(1011);
      expect((await getJson(isolated.port, '/api/board', 'runtime-ws-token')).status).toBe(503);
      snapshot.mockRestore();
      const recovered = new BoardClient(isolated.port);
      try {
        await recovered.open();
        recovered.send({ type: 'auth', token: 'runtime-ws-token' });
        await recovered.waitFor((frame) => frame.type === 'board', 'runtime recovery with same token');
        expect(recovered.frames.some((frame) => frame.type === 'error')).toBe(false);
        expect((await getJson(isolated.port, '/api/board', 'runtime-ws-token')).status).toBe(200);
      } finally { await recovered.close(); }
    } finally { snapshot.mockRestore(); await client.terminate(); await isolated.close(); }
  });

  it('auth → auth_ok → immediate snapshot; changes push fresh snapshots', async () => {
    const client = new BoardClient(harness.port);
    await client.open();
    client.send({ type: 'auth', token: 'ws-board-token' });
    await client.waitFor((f) => f.type === 'auth_ok', 'auth_ok');
    await client.waitFor((f) => f.type === 'board', 'initial snapshot');
    const pushesBefore = client.frames.filter((f) => f.type === 'board').length;
    // A ledger write lands → a new snapshot arrives.
    harness.api.addJob({ id: 'push-job', repo: 'r', title: 'push' });
    await client.waitFor((f) => f.type === 'board' && client.frames.filter((x) => x.type === 'board').length > pushesBefore, 'pushed snapshot');
    const last = client.frames
      .filter((f) => f.type === 'board')
      .at(-1) as unknown as { snapshot: { repos: { jobs: { id: string }[] }[] } };
    expect(last.snapshot.repos.some((r) => r.jobs.some((j) => j.id === 'push-job'))).toBe(true);
    await client.close();
  });

  it('a refreshed incident detail reaches a connected board at once — same id, first failure kept, no heartbeat needed', async () => {
    const quiet = await boot('ws-refresh-token', { heartbeatMs: 0 });
    try {
      const notifications = new NotificationCenter({ ledger: quiet.api, bus: quiet.bus });
      const times = ['2026-10-07T09:00:00.000Z', '2026-10-07T21:00:00.000Z'];
      let tick = 0;
      const hooks = dreamFailureIncidents(notifications, 'REPAIR', () => new Date(times[tick++]!));
      hooks.onFailure(new Error('first outage'));
      const client = new BoardClient(quiet.port);
      await client.open();
      client.send({ type: 'auth', token: 'ws-refresh-token' });
      await client.waitFor((f) => f.type === 'board', 'initial snapshot');
      type Row = { id: string; kind: string; detail: string | null };
      const incident = (frame: { type: string }): Row | undefined =>
        frame.type === 'board'
          ? (frame as unknown as { snapshot: { notifications: Row[] } }).snapshot.notifications.find((row) => row.kind === DREAM_FAILED_KIND)
          : undefined;
      const initial = incident(client.frames.filter((f) => f.type === 'board').at(-1)!)!;
      expect(initial.detail).toContain('failed pass 1');
      hooks.onFailure(new Error('second outage'));
      await client.waitFor((f) => (incident(f)?.detail ?? '').includes('failed pass 2'), 'refreshed incident detail');
      const refreshed = client.frames.map(incident).filter((row): row is Row => row !== undefined).at(-1)!;
      expect(refreshed.id).toBe(initial.id);
      expect(refreshed.detail).toContain(`First failure (${times[0]}): Error: first outage`);
      expect(refreshed.detail).toContain(`Latest failure (${times[1]}, failed pass 2): Error: second outage`);
      await client.close();
    } finally {
      await quiet.close();
    }
  });

  it('a bad token is a fatal error + close; a non-auth first frame likewise', async () => {
    const bad = new BoardClient(harness.port);
    await bad.open();
    bad.send({ type: 'auth', token: 'nope' });
    const code = await bad.closed;
    expect(code).not.toBe(1000);
    expect(bad.frames.some((f) => f.type === 'error' && (f.message ?? '').includes('invalid token'))).toBe(true);

    const malformed = new BoardClient(harness.port);
    await malformed.open();
    malformed.send('not json at all');
    const code2 = await malformed.closed;
    expect(code2).not.toBe(1000);

    const wrongFirst = new BoardClient(harness.port);
    await wrongFirst.open();
    wrongFirst.send({ type: 'board', snapshot: {} });
    await wrongFirst.closed;
  });

  it('heartbeat sends application-level ping frames (client liveness evidence)', async () => {
    const env = await boot('heartbeat-board-token', { heartbeatMs: 40 });
    try {
      const client = new BoardClient(env.port);
      await client.open();
      client.send({ type: 'auth', token: 'heartbeat-board-token' });
      await client.waitFor((f) => f.type === 'auth_ok', 'auth_ok');
      // The server pings every 40 ms; the JSON ping frame is how the
      // browser client refreshes its stale clock.
      await client.waitFor((f) => f.type === 'ping', 'app ping');
      // Issue #171: the same cadence refreshes the snapshot — supervision
      // activity and ownership classification can change without a ledger
      // event, so a connected board must not stay stale.
      client.frames.length = 0;
      await client.waitFor((f) => f.type === 'board', 'heartbeat snapshot refresh');
      await client.close();
    } finally {
      await env.close();
    }
  });

  it('authed WS clients survive post-auth noise frames (valid JSON or garbage)', async () => {
    const client = new BoardClient(harness.port);
    await client.open();
    client.send({ type: 'auth', token: 'ws-board-token' });
    await client.waitFor((f) => f.type === 'auth_ok', 'auth_ok');
    client.frames.length = 0;
    // Post-auth traffic of any shape is IGNORED — never a fatal close.
    client.send({ type: 'ping' });
    client.send('garbage-not-json');
    harness.api.addJob({ id: 'post-noise', repo: 'r', title: 'still live' });
    await client.waitFor((f) => f.type === 'board', 'snapshot after noise');
    await client.close();
  });

  it('an unclaimed upgrade path is terminated by the board (the last-attached handler)', async () => {
    const stray = new BoardClient(harness.port, '/definitely-not-a-ws');
    const code = await Promise.race([
      stray.closed,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('stray lingered')), 3_000)),
    ]);
    expect(typeof code).toBe('number');
  });
});

describe('board server — empty token config locks every door', () => {
  it('notification shown/ack round-trip (E7): receipts idempotent, ack fires the hook, 404 unknown', async () => {
    const acked: string[] = [];
    const dispositions: string[] = [];
    const dir = tmpDir();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      join(dir, 'config.toml'),
      '[auth]\ntoken = "ack-token"\n[server]\nhost = "127.0.0.1"\nport = 0\n',
      'utf-8',
    );
    const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    const engine = new BoardEngine({ ledger: api, bus });
    const notifications = new NotificationCenter({ ledger: api, bus });
    const board = createBoardServer({
      config: cfg,
      engine,
      ledger: api,
      transcripts: new TranscriptService(join(dir, 'sessions'), { ledger: api }),
      bus,
      notifications,
      onNotificationAck: (id) => acked.push(id),
      onNotificationDisposition: (id) => {
        dispositions.push(id);
      },
      pushDebounceMs: 10,
    });
    const http: HttpServer = createServer((req, res) => {
      if (board.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
      res.writeHead(404);
      res.end();
    });
    board.attach(http);
    await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
    const port = (http.address() as AddressInfo).port;
    try {
      const row = notifications.post({
        kind: 'port-squat',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Another program is using the port Gru Command needs',
        detail: 'port 7665 is held by node (pid a1); stop it, then restart the service',
      });
      // Auth door on the notification endpoints too.
      const anon = await postJson(port, `/api/notifications/${row.id}/ack`, null, { by: 'web' });
      expect(anon.status).toBe(401);
      // Display receipt (idempotent).
      const shown1 = await postJson(port, `/api/notifications/${row.id}/shown`, 'ack-token', { surface: 'web-toast' });
      expect(shown1.status).toBe(200);
      const shown2 = await postJson(port, `/api/notifications/${row.id}/shown`, 'ack-token', { surface: 'web-toast' });
      expect(shown2.status).toBe(200);
      const shownEvents = api
        .listEvents({ limit: 100 })
        .filter((e) => e.kind === 'notification.shown' && (e.payload as { id: string }).id === row.id);
      expect(shownEvents.length).toBe(1);
      // Missing surface is a 400.
      const bad = await postJson(port, `/api/notifications/${row.id}/shown`, 'ack-token', {});
      expect(bad.status).toBe(400);
      const machine = notifications.post({ kind: 'test.machine', routing: 'action-required', severity: 'error', title: 'Gru repair required' });
      const illegal = await postJson(port, `/api/notifications/${machine.id}/ack`, 'ack-token', { by: 'web' });
      expect(illegal.status).toBe(400);
      expect(api.getNotification(machine.id)).toMatchObject({ ackedAt: null, resolvedAt: null });
      expect(api.countPendingActionRequiredIncludingReceipts()).toBeGreaterThan(0);
      // Machine disposition fires the disposition hook exactly once (the
      // supervisor's guarded breaker re-arm rides this in production).
      const disposedRow = await postJson(port, `/api/notifications/${machine.id}/disposition`, 'ack-token', { detail: 'repair lane opened' });
      expect(disposedRow).toMatchObject({ status: 200, body: { resolvedBy: 'gru', ackedAt: null } });
      const disposedAgain = await postJson(port, `/api/notifications/${machine.id}/disposition`, 'ack-token', { detail: 'repeat' });
      expect(disposedAgain.status).toBe(200);
      expect(dispositions).toEqual([machine.id]);
      // Owner Ack fires the hook exactly once, idempotently.
      const ack1 = await postJson(port, `/api/notifications/${row.id}/ack`, 'ack-token', { by: 'web' });
      expect(ack1.status).toBe(200);
      expect((ack1.body as { ackedAt: string | null }).ackedAt).not.toBeNull();
      const ack2 = await postJson(port, `/api/notifications/${row.id}/ack`, 'ack-token', { by: 'web' });
      expect(ack2.status).toBe(200);
      expect(acked).toEqual([row.id]);
      // Unknown id → 404.
      const missing = await postJson(port, '/api/notifications/nope/ack', 'ack-token', { by: 'web' });
      expect(missing.status).toBe(404);
      // A Book of Lessons proposal closes only through Accept/Reject (owner
      // decision 2026-10-07): a plain ack is refused and fires no hook.
      const proposal = notifications.post({
        kind: 'lessons.proposal',
        routing: 'fyi',
        severity: 'info',
        title: 'Book of Lessons: 1 lesson change proposed',
      });
      expect(proposal.routing).toBe('needs-owner');
      const refused = await postJson(port, `/api/notifications/${proposal.id}/ack`, 'ack-token', { by: 'web' });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: 'decision_required' });
      expect(api.getNotification(proposal.id)).toMatchObject({ ackedAt: null, resolvedAt: null });
      expect(acked).toEqual([row.id]);
      // A failing dream's incident closes only on a completed pass (owner
      // decision 2026-10-08): Gru's disposition is refused, the row stays open.
      const dreamFailed = notifications.post({
        kind: 'lessons.dream-failed',
        routing: 'action-required',
        severity: 'error',
        title: 'Lesson dream is failing — the Book of Lessons is not being updated',
      });
      const disposed = await postJson(port, `/api/notifications/${dreamFailed.id}/disposition`, 'ack-token', { detail: 'opened a repair lane' });
      expect(disposed.status).toBe(409);
      expect(disposed.body).toMatchObject({ error: 'producer_resolved', detail: expect.stringContaining('a completed dream pass') });
      expect(api.getNotification(dreamFailed.id)).toMatchObject({ resolvedAt: null, ackedAt: null });
    } finally {
      await board.dispose();
      await new Promise<void>((resolveClose) => {
        http.closeAllConnections();
        http.close(() => resolveClose());
      });
      db.close();
    }
  });

  it('HTTP returns 503 not_configured; WS rejects with a fatal error', async () => {
    const harness = await boot('');
    const res = await getJson(harness.port, '/api/board', null);
    expect(res.status).toBe(503);
    const client = new BoardClient(harness.port);
    await client.open();
    client.send({ type: 'auth', token: '' });
    await client.closed;
    expect(client.frames.some((f) => f.type === 'error' && (f.message ?? '').includes('not configured'))).toBe(true);
    await harness.close();
  });

  it('pages closed receipts on demand, newest-first, with the raw offset cursor (D3)', async () => {
    const harness = await boot('board-test-token');
    try {
      harness.api.addJob({ id: 'job-receipts', repo: 'r', title: 'Receipts', briefing: 'b' });
      harness.api.setJobStatus('job-receipts', 'working');
      harness.api.registerAgent({ id: 'minion-receipts', role: 'minion', jobId: 'job-receipts' });
      const center = new NotificationCenter({ ledger: harness.api, bus: harness.bus });
      for (let i = 0; i < 3; i += 1) {
        center.post({
          kind: `receipt-page-${i}`,
          routing: 'action-required',
          severity: 'error',
          title: `receipt ${i}`,
          agentId: 'minion-receipts',
        });
      }
      harness.api.setJobStatus('job-receipts', 'delivered');
      harness.api.setJobStatus('job-receipts', 'in-review');
      harness.api.setJobStatus('job-receipts', 'merged');
      expect((await getJson(harness.port, '/api/notifications/receipts', null)).status).toBe(401);
      const first = await getJson(harness.port, '/api/notifications/receipts?limit=2', 'board-test-token');
      expect(first.status).toBe(200);
      const firstBody = first.body as { receipts: { id: string }[]; nextOffset: number; hasMore: boolean };
      expect(firstBody.receipts).toHaveLength(2);
      expect(firstBody.hasMore).toBe(true);
      const second = await getJson(
        harness.port,
        `/api/notifications/receipts?offset=${firstBody.nextOffset}&limit=2`,
        'board-test-token',
      );
      const secondBody = second.body as { receipts: { id: string }[]; hasMore: boolean };
      expect(secondBody.receipts).toHaveLength(1);
      expect(secondBody.hasMore).toBe(false);
    } finally {
      await harness.close();
    }
  });
});

describe('board server — report-handback decision signals (issue #314)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2029-12-31T23:59:59.000Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  function publishReport(harness: Awaited<ReturnType<typeof boot>>, jobId: string): string {
    harness.api.addJob({ id: jobId, repo: 'r', title: 'Review report', deliverable: 'review', commissioner: 'gru' });
    harness.api.setJobStatus(jobId, 'working');
    harness.api.setJobStatus(jobId, 'delivered');
    const delivery = harness.api.appendCustomEvent({ kind: 'job.delivered', jobId, payload: { sha: 'reviewed-head' } });
    harness.api.openReportObligation({ jobId, observedAtSeq: delivery.seq });
    const result = reconcileReportClosures({
      ledger: harness.api,
      notifications: new NotificationCenter({ ledger: harness.api, bus: harness.bus }),
    });
    expect(result).toMatchObject({ opened: 0, published: 1, failed: 0 });
    return harness.api.findNotificationByKind(`silas.report-handback.${jobId}`, 'active')!.id;
  }

  async function reportItem(harness: Awaited<ReturnType<typeof boot>>, notificationId: string): Promise<MailboxItem> {
    const page = await getJson(harness.port, '/api/mailbox', 'report-signal-token');
    expect(page.status).toBe(200);
    const item = (page.body as { items: MailboxItem[] }).items.find((row) => row.notificationIds.includes(notificationId));
    expect(item).toBeDefined();
    return item!;
  }

  function holdInput(item: MailboxItem) {
    return { subject: item.subject, decision: 'hold', covers: item.reasons.map((reason) => reason.signal),
      basis_fingerprint: item.basis, reason: 'Await the correlated report disposition', by: 'gru',
      recheck_at: '2030-01-01T00:00:00.000Z', client_key: `hold-${item.id}` };
  }

  async function roundTrip(jobId: string): Promise<void> {
    const harness = await boot('report-signal-token');
    try {
      const notificationId = publishReport(harness, jobId);
      const item = await reportItem(harness, notificationId);
      const signal = `report-handback.${jobId}`;
      expect(item.reasons.map((reason) => reason.signal)).toEqual([signal]);
      expect(item.state).toBe('needs-gru');
      const input = holdInput(item);
      expect((await postJson(harness.port, '/api/decisions', null, input)).status).toBe(401);
      expect((await postJson(harness.port, '/api/decisions', 'wrong-token', input)).status).toBe(401);
      expect(harness.api.listDecisions()).toHaveLength(0);
      const written = await postJson(harness.port, '/api/decisions', 'report-signal-token', input);
      expect(written.status).toBe(201);
      const decision = written.body as DecisionRecord;
      expect(decision).toMatchObject({ subject: item.subject, covers: [signal], basisFingerprint: item.basis });
      const retry = await postJson(harness.port, '/api/decisions', 'report-signal-token', input);
      expect(retry.body).toEqual(decision);
      const listed = await getJson(harness.port, `/api/decisions?subject=${encodeURIComponent(item.subject)}`, 'report-signal-token');
      expect(listed.body).toMatchObject({ decisions: [decision] });
      const query = { subject: item.subject, signal, basis: item.basis, now: '2029-12-31T23:59:59.000Z' };
      expect(harness.api.coveringDecision(query)?.id).toBe(decision.id);
      expect(harness.api.coveringDecision({ ...query, basis: 'changed-basis' })).toBeNull();
      expect(harness.api.coveringDecision({ ...query, now: input.recheck_at })).toBeNull();
      const disposition = await postJson(harness.port, `/api/mailbox/${encodeURIComponent(item.id)}/disposition`, 'report-signal-token', {
        basis: item.basis, state: 'waiting', owner: 'owner', detail: 'Hold on this exact report',
        dependency: 'owner authorization for report disposition', recheckAt: input.recheck_at,
        references: [{ kind: 'decision', id: decision.id }],
      });
      expect(disposition.status).toBe(200);
      expect(await reportItem(harness, notificationId)).toMatchObject({ basis: item.basis, state: 'waiting' });
      expect(harness.api.reconcileMailbox(input.recheck_at).find((row) => row.id === item.id)?.state).toBe('needs-gru');
      // New source evidence invalidates the exact-basis disposition, not its durable history.
      harness.api.updateNotificationDetail(notificationId, 'Changed report evidence');
      const changed = await reportItem(harness, notificationId);
      expect(changed.basis).not.toBe(item.basis);
      expect(changed.state).toBe('needs-gru');
      expect(harness.api.coveringDecision({ ...query, basis: changed.basis })).toBeNull();
      expect(harness.api.getJob(jobId)?.status).toBe('delivered');
      expect(harness.api.findReportObligation(jobId)?.state).toBe('open');
    } finally { await harness.close(); }
  }

  it('round-trips the 59-character reported fixture through the authenticated API', () => roundTrip(`review-${'a'.repeat(52)}`));
  it('round-trips the 128-character job boundary through the authenticated API', () => roundTrip(`review-${'a'.repeat(120)}a`));
  it('round-trips the case-sensitive and punctuation job boundary through the authenticated API', () => roundTrip(`Review-${'a'.repeat(117)}A._9`));
  it('round-trips the existing short signal through the authenticated API', () => roundTrip('review-old'));

  async function sharedPrefix(suffix: string): Promise<void> {
    const harness = await boot('report-signal-token');
    try {
      const prefix = `review-${'a'.repeat(120)}`;
      const firstNotice = publishReport(harness, `${prefix}a`);
      const secondNotice = publishReport(harness, `${prefix}${suffix}`);
      const first = await reportItem(harness, firstNotice);
      const second = await reportItem(harness, secondNotice);
      expect(first.subject).not.toBe(second.subject);
      expect(first.reasons[0]!.signal).not.toBe(second.reasons[0]!.signal);
      const written = await postJson(harness.port, '/api/decisions', 'report-signal-token', holdInput(first));
      expect(written.status).toBe(201);
      const decision = written.body as DecisionRecord;
      const query = { subject: first.subject, signal: first.reasons[0]!.signal, basis: first.basis };
      expect(harness.api.coveringDecision(query)?.id).toBe(decision.id);
      expect(harness.api.coveringDecision({ ...query, subject: second.subject })).toBeNull();
      expect(harness.api.coveringDecision({ ...query, signal: second.reasons[0]!.signal })).toBeNull();
      expect(harness.api.coveringDecision({ subject: second.subject, signal: second.reasons[0]!.signal, basis: second.basis })).toBeNull();
      expect((await reportItem(harness, secondNotice)).state).toBe('needs-gru');
    } finally { await harness.close(); }
  }

  it('keeps long shared-prefix identities independent', () => sharedPrefix('b'));
  it('keeps case-distinct shared-prefix identities independent', () => sharedPrefix('A'));

  it('clearing a long mixed-case decision preserves history and reopens its waiting mailbox item', async () => {
    const harness = await boot('report-signal-token');
    try {
      const jobId = `Review-${'A'.repeat(121)}`;
      const notificationId = publishReport(harness, jobId);
      const item = await reportItem(harness, notificationId);
      const input = holdInput(item);
      const written = await postJson(harness.port, '/api/decisions', 'report-signal-token', input);
      expect(written.status).toBe(201);
      const decision = written.body as DecisionRecord;
      const disposition = await postJson(harness.port, `/api/mailbox/${encodeURIComponent(item.id)}/disposition`, 'report-signal-token', {
        basis: item.basis, state: 'waiting', owner: 'owner', detail: 'Await owner authorization',
        dependency: 'owner authorization for report disposition', recheckAt: input.recheck_at,
        references: [{ kind: 'decision', id: decision.id }],
      });
      expect(disposition.status).toBe(200);
      expect((await reportItem(harness, notificationId)).state).toBe('waiting');
      const clear = await postJson(harness.port, `/api/decisions/${decision.id}/clear`, 'report-signal-token', { by: 'owner', reason: 'Authorization granted' });
      expect(clear.status).toBe(200);
      expect(harness.api.getDecision(decision.id)).toMatchObject({ subject: item.subject, covers: decision.covers,
        basisFingerprint: item.basis, clearedAt: '2029-12-31T23:59:59.000Z', clearedBy: 'owner' });
      expect(harness.api.coveringDecision({ subject: item.subject, signal: decision.covers[0]!, basis: item.basis })).toBeNull();
      expect(await reportItem(harness, notificationId)).toMatchObject({ basis: item.basis, state: 'needs-gru' });
      expect(harness.api.getJob(jobId)?.status).toBe('delivered');
    } finally { await harness.close(); }
  });

  async function rejectAttentionOnlyReportClosure(decisionKind: 'acted' | 'dismissed'): Promise<void> {
    const harness = await boot('report-signal-token');
    try {
      const jobId = `Review-${'A'.repeat(121)}`;
      const notificationId = publishReport(harness, jobId);
      const item = await reportItem(harness, notificationId);
      const written = await postJson(harness.port, '/api/decisions', 'report-signal-token', { ...holdInput(item), decision: decisionKind });
      expect(written.status).toBe(201);
      const decision = written.body as DecisionRecord;
      expect(decision.covers).toEqual([`report-handback.${jobId}`]);
      const resolved = await postJson(harness.port, `/api/mailbox/${encodeURIComponent(item.id)}/disposition`, 'report-signal-token', {
        basis: item.basis, state: 'resolved', owner: 'gru', detail: 'Exact report attention accounted',
        references: [{ kind: 'decision', id: decision.id }],
      });
      // GH-313 made this item producer-owned custody: a valid long-key
      // decision is readable coverage, never proof that the report settled.
      expect(resolved.status).toBe(409);
      expect(resolved.body).toMatchObject({ error: 'mailbox_conflict', detail: expect.stringContaining('producer-owned') });
      expect(await reportItem(harness, notificationId)).toMatchObject({ basis: item.basis, state: 'needs-gru', producerOwned: true });
      expect(harness.api.coveringDecision({ subject: item.subject, signal: decision.covers[0]!, basis: item.basis })?.id).toBe(decision.id);
      expect(harness.api.getDecision(decision.id)).toEqual(decision);
      expect(harness.api.getNotification(notificationId)).toMatchObject({ ackedAt: null, resolvedAt: null });
      expect(harness.api.getJob(jobId)?.status).toBe('delivered');
      expect(harness.api.findReportObligation(jobId)).toMatchObject({ state: 'open', settlement: null });
    } finally { await harness.close(); }
  }

  it('an acted long mixed-case decision cannot close producer-owned report custody', () => rejectAttentionOnlyReportClosure('acted'));
  it('a dismissed long mixed-case decision cannot close producer-owned report custody', () => rejectAttentionOnlyReportClosure('dismissed'));

  it('rejects malformed and oversized signals without persisting a decision', async () => {
    const harness = await boot('report-signal-token');
    try {
      const item = await reportItem(harness, publishReport(harness, 'review-validation'));
      for (const signal of ['', 'a'.repeat(65), `report-handback.${'a'.repeat(129)}`, 'Report-handback.valid',
        `report-handback._${'a'.repeat(100)}`, `report-handback..${'a'.repeat(100)}`, 'report-handback.Unsafe/Path',
        'report-handback.unsafe id', 'report-handback.bad\nvalue', 'report-handback.bad\n', 'report-handback.é', 'PR-CONFLICT']) {
        const rejected = await postJson(harness.port, '/api/decisions', 'report-signal-token', { ...holdInput(item), covers: [signal] });
        expect(rejected.status, signal).toBe(400);
        expect(rejected.body).toMatchObject({ error: 'bad_request', detail: expect.stringContaining('decision signal') });
        if (signal === 'report-handback.Unsafe/Path') {
          expect(rejected.body).toMatchObject({ detail: expect.stringContaining('suffix must be a safe job id') });
        }
      }
      expect(harness.api.listDecisions()).toHaveLength(0);
      expect((await reportItem(harness, item.notificationIds[0]!)).state).toBe('needs-gru');
    } finally { await harness.close(); }
  });
});

describe('board server — decision memory (issue #218)', () => {
  it('decision routes are bearer-authed, create idempotently, list, and clear', async () => {
    const harness = await boot('board-test-token');
    try {
      const decisionBody = {
        subject: 'pr:mssoka/gru-command#148',
        decision: 'hold',
        covers: ['pr-conflict'],
        basis_fingerprint: 'aaaa',
        reason: 'existing ownership/integration hold',
        by: 'gru',
        client_key: 'http-idem-1',
      };
      // Locked door without the bearer.
      expect((await postJson(harness.port, '/api/decisions', null, decisionBody)).status).toBe(401);
      expect((await postJson(harness.port, '/api/decisions/whatever/clear', null, { by: 'gru', reason: 'r' })).status).toBe(401);
      expect((await getJson(harness.port, '/api/decisions', null)).status).toBe(401);

      const first = await postJson(harness.port, '/api/decisions', 'board-test-token', decisionBody);
      expect(first.status).toBe(201);
      const created = first.body as { id: string; subject: string; covers: string[]; recheckAt: string | null };
      expect(created.subject).toBe('pr:mssoka/gru-command#148');
      expect(created.covers).toEqual(['pr-conflict']);

      // Retry with the same client_key returns the SAME decision — never a second row.
      const retry = await postJson(harness.port, '/api/decisions', 'board-test-token', decisionBody);
      expect((retry.body as { id: string }).id).toBe(created.id);
      expect(((await getJson(harness.port, '/api/decisions', 'board-test-token')).body as { decisions: unknown[] }).decisions).toHaveLength(1);

      // Validation failures are loud 400s.
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, decision: 'maybe', client_key: 'bad-1' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, by: 'minion', client_key: 'bad-2' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, covers: 'pr-conflict', client_key: 'bad-3' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, subject: 'no-colon', client_key: 'bad-4' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, subject: 'bogus:key', client_key: 'bad-5' })).status,
      ).toBe(400);
      // Present-but-empty optional fields are LOUD 400s — never silent
      // broadening ("" fingerprint → any-basis) or silent recheck removal.
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, basis_fingerprint: '', client_key: 'bad-6' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, recheck_at: '', client_key: 'bad-7' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, client_key: '' })).status,
      ).toBe(400);
      expect(
        (await postJson(harness.port, '/api/decisions', 'board-test-token', { ...decisionBody, recheck_at: 'March 5 2030', client_key: 'bad-8' })).status,
      ).toBe(400);

      // The board snapshot carries active decisions (subject, decision, by, recheck).
      const snapshot = (await getJson(harness.port, '/api/board', 'board-test-token')).body as {
        activeDecisions: { id: string; subject: string; decision: string; by: string; recheckAt: string | null }[];
        activeDecisionCount: number;
      };
      expect(snapshot.activeDecisions).toHaveLength(1);
      expect(snapshot.activeDecisionCount).toBe(1);
      expect(snapshot.activeDecisions[0]).toMatchObject({
        id: created.id, subject: created.subject, decision: 'hold', by: 'gru', recheckAt: null,
      });

      // subject filter + active filter on the listing.
      const subjectQuery = encodeURIComponent('pr:mssoka/gru-command#148');
      const listed = (await getJson(harness.port, `/api/decisions?subject=${subjectQuery}&active=1`, 'board-test-token')).body as {
        decisions: { id: string }[];
      };
      expect(listed.decisions.map((d) => d.id)).toEqual([created.id]);

      // Clear: unknown id is a typed 404; the real clear re-opens the subject.
      expect(
        (await postJson(harness.port, '/api/decisions/does-not-exist/clear', 'board-test-token', { by: 'gru', reason: 'r' })).status,
      ).toBe(404);
      const cleared = await postJson(harness.port, `/api/decisions/${created.id}/clear`, 'board-test-token', { by: 'owner', reason: 'hold lifted' });
      expect(cleared.status).toBe(200);
      expect((cleared.body as { clearedAt: string | null }).clearedAt).not.toBeNull();
      expect(((await getJson(harness.port, '/api/decisions?active=1', 'board-test-token')).body as { decisions: unknown[] }).decisions).toHaveLength(0);
      expect(((await getJson(harness.port, '/api/decisions', 'board-test-token')).body as { decisions: unknown[] }).decisions).toHaveLength(1);
      const afterClear = (await getJson(harness.port, '/api/board', 'board-test-token')).body as { activeDecisions: unknown[]; activeDecisionCount: number };
      expect(afterClear.activeDecisions).toHaveLength(0);
      expect(afterClear.activeDecisionCount).toBe(0);
    } finally {
      await harness.close();
    }
  });
});
describe('board server — guarded machine re-arm and the discussion bridge (R1 fixes)', () => {
  it('a refused re-arm is a typed 409 that consumes nothing; the same control retries once the fence clears', async () => {
    let refusal: { ok: boolean; reason?: string; rearmed?: boolean; superseded?: boolean } | null = {
      ok: false,
      reason: 'job "parked-lane" is parked (owner/ops hold)',
    };
    const hookCalls: string[] = [];
    const { port, api, close } = await boot('board-test-token', {
      onNotificationDisposition: (id) => {
        hookCalls.push(id);
        return refusal ?? { ok: true };
      },
    });
    try {
      api.recordNotification({
        id: 'machine-rearm',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped: restart ladder tripped',
        detail: 'breaker open',
      });
      const refused = await postJson(port, '/api/notifications/machine-rearm/disposition', 'board-test-token', {
        detail: 'fix landed',
      });
      expect(refused).toMatchObject({ status: 409, body: { error: 'rearm_refused', code: 'rearm_refused' } });
      // Nothing was recorded: the alert, its ack state and its retryable
      // debt all survive the refusal.
      expect(api.getNotification('machine-rearm')?.resolvedAt).toBeNull();
      expect(api.getNotification('machine-rearm')?.ackedAt).toBeNull();
      expect(
        api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.rearm-refused'),
      ).toHaveLength(1);
      // An ordinary re-arm refusal never claims a close action.
      expect(api.listEvents({ limit: 100 }).find((event) => event.kind === 'notification.rearm-refused')?.payload)
        .not.toHaveProperty('action');
      // The fence clears: the SAME control (no new alert, no new id) is
      // accepted and the row closes with the truthful re-arm outcome.
      refusal = null;
      const accepted = await postJson(port, '/api/notifications/machine-rearm/disposition', 'board-test-token', {
        detail: 'hold lifted',
      });
      expect(accepted).toMatchObject({ status: 200, body: { rearm: 'accepted' } });
      expect((accepted.body as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
      expect(api.getNotification('machine-rearm')?.resolvedBy).toBe('gru');
      // A repeat disposition of the resolved row is idempotent and never
      // re-runs the guarded re-arm (the hook is skipped).
      const repeat = await postJson(port, '/api/notifications/machine-rearm/disposition', 'board-test-token', {
        detail: 'duplicate',
      });
      expect(repeat).toMatchObject({ status: 200, body: { rearm: 'not_applicable' } });
      expect(hookCalls).toEqual(['machine-rearm', 'machine-rearm']);
      // #385: a stop closed as superseded (its captured turn will never
      // replay) records the disposition WITHOUT a restart, and says so.
      api.recordNotification({
        id: 'machine-superseded', kind: 'supervision.breaker', routing: 'action-required', severity: 'error',
        title: 'Lane stopped: restart ladder tripped', detail: 'breaker open',
      });
      refusal = { ok: true, rearmed: false, superseded: true };
      const superseded = await postJson(port, '/api/notifications/machine-superseded/disposition', 'board-test-token', {
        detail: 'parked then resumed; re-briefing the lane',
      });
      expect(superseded).toMatchObject({ status: 200, body: { rearm: 'superseded' } });
      expect(api.getNotification('machine-superseded')?.resolvedBy).toBe('gru');
    } finally {
      await close();
    }
  });

  it('refuses a disposition the ledger would refuse BEFORE the supervisor acts on it, with a typed 409 (#385)', async () => {
    let consulted = 0;
    let changeDuringConsult: (() => void) | null = null;
    let consultOutcome: { readonly ok: boolean; readonly rearmed?: boolean; readonly superseded?: boolean } = { ok: true };
    const harness = await boot('board-test-token', { onNotificationDisposition: () => { consulted += 1; changeDuringConsult?.(); return consultOutcome; } });
    try {
      // An informational row takes no machine disposition: refused before
      // the supervisor is consulted, so no stop can close beside it.
      const fyi = harness.notifications.post({ kind: 'job.note', routing: 'fyi', severity: 'info', title: 'for your information' });
      expect(harness.api.machineDispositionRefusal(fyi.id)).toMatch(/only action-required notifications accept a machine disposition/u);
      const response = await postJson(harness.port, `/api/notifications/${encodeURIComponent(fyi.id)}/disposition`, 'board-test-token', { detail: 'tried anyway' });
      expect(response).toMatchObject({ status: 409, body: { error: 'disposition_refused', code: 'disposition_refused', rearm: 'not_applicable', detail: expect.stringMatching(/only action-required notifications[^—]*$/u) } });
      expect(consulted).toBe(0);
      expect(harness.api.getNotification(fyi.id)).toMatchObject({ resolvedAt: null });
      // An informational row already resolved is refused the same typed way.
      harness.api.resolveNotificationById(fyi.id, 'producer');
      expect(harness.api.getNotification(fyi.id)?.resolvedAt).not.toBeNull();
      expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(fyi.id)}/disposition`, 'board-test-token', { detail: 'again' }))
        .toMatchObject({ status: 409, body: { error: 'disposition_refused', code: 'disposition_refused', rearm: 'not_applicable' } });
      expect(consulted).toBe(0);
      // A row that changes between the check and its disposal is refused by
      // the disposal's own re-check, the same typed way.
      const breaker = harness.notifications.post({ kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Lane stopped' });
      consulted = 0;
      changeDuringConsult = () => { harness.api.updateNotificationTriage(breaker.id, 'fyi', null); };
      const actedEvents = () => harness.api.listEvents({ limit: 5000 }).filter((event) => event.kind === 'notification.disposition-refused-after-rearm').map((event) => event.payload);
      // The supervisor had already acted: the refusal says so and records it —
      // for a re-arm and a superseded close alike; a pure record says nothing.
      for (const [outcome, rearm] of [[{ ok: true }, 'accepted'], [{ ok: true, rearmed: false, superseded: true }, 'superseded'], [{ ok: true, rearmed: false }, 'not_applicable']] as const) {
        harness.api.updateNotificationTriage(breaker.id, 'action-required', null);
        consulted = 0; consultOutcome = outcome;
        const before = actedEvents().length;
        const raced = await postJson(harness.port, `/api/notifications/${encodeURIComponent(breaker.id)}/disposition`, 'board-test-token', { detail: `raced ${rearm}` });
        expect(raced, rearm).toMatchObject({ status: 409, body: { error: 'disposition_refused', code: 'disposition_refused', rearm } });
        const detail = (raced.body as { detail: string }).detail;
        if (rearm === 'not_applicable') {
          expect(detail, rearm).not.toMatch(/supervisor had already acted/u);
          expect(actedEvents(), rearm).toHaveLength(before);
        } else {
          expect(detail, rearm).toMatch(new RegExp(`^only action-required notifications .* — the supervisor had already acted on it \\(rearm: ${rearm}\\); the alert stays open: retriage or resolve it$`, 'u'));
          const after = actedEvents();
          expect(after, rearm).toHaveLength(before + 1);
          expect(after, rearm).toContainEqual({ id: breaker.id, rearm, outcome: 'refused', reason: expect.stringMatching(/only action-required notifications/u) });
        }
        expect(consulted, rearm).toBe(1);
        expect(harness.api.getNotification(breaker.id), rearm).toMatchObject({ resolvedAt: null });
      }
      // An event that cannot be written is said, never a 500 in place of the refusal.
      harness.api.updateNotificationTriage(breaker.id, 'action-required', null);
      consultOutcome = { ok: true };
      const append = harness.api.appendCustomEvent.bind(harness.api);
      const failingEvent = vi.spyOn(harness.api, 'appendCustomEvent').mockImplementation((input) => {
        if (input.kind === 'notification.disposition-refused-after-rearm') throw new Error('ledger full');
        return append(input);
      });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(breaker.id)}/disposition`, 'board-test-token', { detail: 'raced, unrecorded' }))
          .toMatchObject({ status: 409, body: { rearm: 'accepted', detail: expect.stringMatching(/\(rearm: accepted\) \(and that could not be recorded in the ledger\); the alert stays open/u) } });
        expect(failingEvent.mock.calls.some(([input]) => input.kind === 'notification.disposition-refused-after-rearm')).toBe(true);
      } finally { failingEvent.mockRestore(); }
      // A row removed while the supervisor acted answers 404 — and says the supervisor acted.
      const removed = harness.notifications.post({ kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Lane stopped again' });
      changeDuringConsult = () => { (harness.api as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db.prepare('DELETE FROM notifications WHERE id = ?').run(removed.id); };
      expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(removed.id)}/disposition`, 'board-test-token', { detail: 'raced away' }))
        .toMatchObject({ status: 404, body: { error: 'not_found', rearm: 'accepted', detail: expect.stringMatching(/not found — the supervisor had already acted on it \(rearm: accepted\)/u) } });
      expect(actedEvents()).toContainEqual({ id: removed.id, rearm: 'accepted', outcome: 'removed', reason: `notification "${removed.id}" not found` });
      changeDuringConsult = null;
      // A disposal failing any other way after the supervisor acted is a typed
      // 500 that says so, and is recorded.
      const failing = harness.notifications.post({ kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Lane stopped once more' });
      consultOutcome = { ok: true };
      const disposal = vi.spyOn(harness.api, 'disposeMachineNotification').mockImplementation(() => { throw new Error('ledger locked'); });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(failing.id)}/disposition`, 'board-test-token', { detail: 'disposal fails' }))
          .toMatchObject({ status: 500, body: { error: 'disposition_failed', code: 'disposition_failed', rearm: 'accepted', detail: expect.stringMatching(/^Error: ledger locked — the supervisor had already acted on it \(rearm: accepted\); the alert stays open/u) } });
      } finally { disposal.mockRestore(); }
      expect(actedEvents()).toContainEqual({ id: failing.id, rearm: 'accepted', outcome: 'failed', reason: 'Error: ledger locked' });
      // Its recorded reason is cut on code points — never half an emoji.
      const long = vi.spyOn(harness.api, 'disposeMachineNotification').mockImplementation(() => { throw new Error(`${'x'.repeat(492)}\u{1F600}tail`); });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(failing.id)}/disposition`, 'board-test-token', { detail: 'long failure' }))
          .toMatchObject({ status: 500, body: { error: 'disposition_failed' } });
      } finally { long.mockRestore(); }
      expect(actedEvents()).toContainEqual({ id: failing.id, rearm: 'accepted', outcome: 'failed', reason: `Error: ${'x'.repeat(492)}\u{1F600}` });
      // An error with no text is named, and an event that cannot be written is said on the 500 too.
      const silentDisposal = vi.spyOn(harness.api, 'disposeMachineNotification').mockImplementation(() => { throw Object.assign(new Error(''), { toString: () => '' }); });
      const appendFailing = harness.api.appendCustomEvent.bind(harness.api);
      const unrecorded = vi.spyOn(harness.api, 'appendCustomEvent').mockImplementation((input) => {
        if (input.kind === 'notification.disposition-refused-after-rearm') throw new Error('ledger full');
        return appendFailing(input);
      });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(failing.id)}/disposition`, 'board-test-token', { detail: 'silent failure' }))
          .toMatchObject({ status: 500, body: { error: 'disposition_failed', rearm: 'accepted', detail: 'an error with no text — the supervisor had already acted on it (rearm: accepted) (and that could not be recorded in the ledger); the alert stays open: retriage or resolve it' } });
      } finally { unrecorded.mockRestore(); silentDisposal.mockRestore(); }
      // Text that is only blanks is no text, on the 500 and in its record.
      const blank = vi.spyOn(harness.api, 'disposeMachineNotification').mockImplementation(() => { throw Object.assign(new Error(''), { toString: () => ' \t ' }); });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(failing.id)}/disposition`, 'board-test-token', { detail: 'blank failure' }))
          .toMatchObject({ status: 500, body: { error: 'disposition_failed', detail: expect.stringMatching(/^an error with no text — the supervisor had already acted on it/u) } });
      } finally { blank.mockRestore(); }
      expect(actedEvents()).toContainEqual({ id: failing.id, rearm: 'accepted', outcome: 'failed', reason: 'an error with no text' });
      // One that cannot print is still a typed 500 that names it so.
      const unprintable = vi.spyOn(harness.api, 'disposeMachineNotification').mockImplementation(() => { throw Object.assign(new Error(''), { toString: () => { throw new Error('no'); } }); });
      try {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(failing.id)}/disposition`, 'board-test-token', { detail: 'unprintable failure' }))
          .toMatchObject({ status: 500, body: { error: 'disposition_failed', rearm: 'accepted', detail: expect.stringMatching(/^an error that cannot be printed — the supervisor had already acted on it/u) } });
      } finally { unprintable.mockRestore(); }
      // A resolved action-required row stays an idempotent retry.
      const note = harness.notifications.post({ kind: 'job.note', routing: 'action-required', severity: 'info', title: 'handled' });
      for (const attempt of ['first', 'retry']) {
        expect(await postJson(harness.port, `/api/notifications/${encodeURIComponent(note.id)}/disposition`, 'board-test-token', { detail: attempt }), attempt)
          .toMatchObject({ status: 200, body: { id: note.id, resolvedBy: 'gru' } });
      }
      // The ledger helper applies the self-closing rule too (the route answers
      // that case earlier, as producer_resolved).
      const dream = harness.notifications.post({ kind: 'lessons.dream-failed', routing: 'action-required', severity: 'error', title: 'dream failed' });
      expect(harness.api.machineDispositionRefusal(dream.id)).toMatch(/closes itself on a completed dream pass/u);
      expect(harness.api.machineDispositionRefusal('no-such-alert')).toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('the production supervisor binding preserves a real refusal through the authenticated disposition route', async () => {
    let disposition: ((id: string) => ReturnType<Supervisor['onNotificationDisposed']>) | null = null;
    const harness = await boot('board-test-token', {
      onNotificationDisposition: (id) => (disposition === null ? undefined : disposition(id)),
    });
    const registryTap: { listener: ((envelope: AgentEventEnvelope) => void) | null } = { listener: null };
    const registry: SupervisorRegistry = {
      onAgentEvent: (listener) => {
        registryTap.listener = listener;
        return () => { registryTap.listener = null; };
      },
      getHandle: () => null,
      quarantineHandle: () => {},
      spawn: async () => { throw new Error('parked re-arm must refuse before spawn'); },
      disposeHandle: async () => {},
    };
    const supervisor = new Supervisor({
      config: { enabled: true, turnSilenceMs: 60_000, restartWindowMs: 600_000, maxRestarts: 3, restartBackoffMs: 1_000 },
      registry,
      ledger: harness.api,
      notifications: harness.notifications,
      tickMs: 5_000,
    });
    disposition = bindSupervisorNotificationDisposition(supervisor);
    try {
      supervisor.start();
      harness.api.addJob({ id: 'real-parked-lane', repo: 'fixture', title: 'parked lane' });
      harness.api.setJobStatus('real-parked-lane', 'parked');
      harness.api.registerAgent({ id: 'real-stopped-agent', role: 'minion', jobId: 'real-parked-lane' });
      registryTap.listener?.({ agentId: 'real-stopped-agent', role: 'minion', sessionFile: null, phase: 'spawned' });
      const internals = supervisor as unknown as { agents: Map<string, unknown>; tripBreaker(agent: unknown): void };
      const agent = internals.agents.get('real-stopped-agent');
      if (agent === undefined) throw new Error('supervisor did not adopt the fixture agent');
      internals.tripBreaker(agent);
      const stop = harness.api.listNotifications({ limit: 50 }).find((row) => row.agentId === 'real-stopped-agent' && row.kind === 'supervision.breaker');
      if (stop === undefined) throw new Error('supervisor did not post the breaker control');

      const response = await postJson(harness.port, `/api/notifications/${encodeURIComponent(stop.id)}/disposition`, 'board-test-token', {
        detail: 'retry after hold review',
      });
      expect(response).toMatchObject({ status: 409, body: { error: 'rearm_refused', code: 'rearm_refused' } });
      expect(harness.api.getNotification(stop.id)).toMatchObject({ resolvedAt: null, ackedAt: null });
    } finally {
      supervisor.dispose();
      await harness.close();
    }
  });

  it('keeps a restored breaker control open when disposition precedes agent adoption', async () => {
    let disposition: ((id: string) => ReturnType<Supervisor['onNotificationDisposed']>) | null = null;
    const harness = await boot('board-test-token', {
      onNotificationDisposition: (id) => (disposition === null ? undefined : disposition(id)),
    });
    const registryTap: { listener: ((envelope: AgentEventEnvelope) => void) | null } = { listener: null };
    const registry: SupervisorRegistry = {
      onAgentEvent: (listener) => {
        registryTap.listener = listener;
        return () => { registryTap.listener = null; };
      },
      getHandle: () => null,
      quarantineHandle: () => {},
      spawn: async () => { throw new Error('an unadopted restored stop must refuse before spawn'); },
      disposeHandle: async () => {},
    };
    const config = { enabled: true, turnSilenceMs: 60_000, restartWindowMs: 600_000, maxRestarts: 3, restartBackoffMs: 1_000 };
    const supervisor = new Supervisor({
      config,
      registry,
      ledger: harness.api,
      notifications: harness.notifications,
      tickMs: 5_000,
    });
    let originalDisposed = false;
    let restored: Supervisor | null = null;
    disposition = bindSupervisorNotificationDisposition(supervisor);
    try {
      supervisor.start();
      harness.api.addJob({ id: 'restore-before-adopt-job', repo: 'fixture', title: 'restored breaker control' });
      harness.api.setJobStatus('restore-before-adopt-job', 'working');
      harness.api.registerAgent({ id: 'restore-before-adopt-agent', role: 'minion', jobId: 'restore-before-adopt-job' });
      registryTap.listener?.({ agentId: 'restore-before-adopt-agent', role: 'minion', sessionFile: null, phase: 'spawned' });
      const internals = supervisor as unknown as { agents: Map<string, unknown>; tripBreaker(agent: unknown): void };
      const agent = internals.agents.get('restore-before-adopt-agent');
      if (agent === undefined) throw new Error('supervisor did not adopt the fixture agent');
      internals.tripBreaker(agent);
      const stop = harness.api.listNotifications({ limit: 50 }).find(
        (row) => row.agentId === 'restore-before-adopt-agent' && row.kind === 'supervision.breaker',
      );
      if (stop === undefined) throw new Error('supervisor did not post the breaker control');

      supervisor.dispose();
      originalDisposed = true;
      restored = new Supervisor({ config, registry, ledger: harness.api, notifications: harness.notifications, tickMs: 5_000 });
      disposition = bindSupervisorNotificationDisposition(restored);
      restored.start();
      expect(restored.viewFor('restore-before-adopt-agent')).toMatchObject({ state: 'stopped', breakerOpen: true });

      const response = await postJson(
        harness.port,
        `/api/notifications/${encodeURIComponent(stop.id)}/disposition`,
        'board-test-token',
        { detail: 'retry after adoption' },
      );
      expect(response).toMatchObject({ status: 409, body: { error: 'rearm_refused', code: 'rearm_refused' } });
      expect(harness.api.getNotification(stop.id)).toMatchObject({ resolvedAt: null, ackedAt: null });
      expect(restored.viewFor('restore-before-adopt-agent')).toMatchObject({ state: 'stopped', breakerOpen: true });
    } finally {
      restored?.dispose();
      if (!originalDisposed) supervisor.dispose();
      await harness.close();
    }
  });

  it('re-fences a pre-spawn re-arm failure through the authenticated disposition route', async () => {
    let disposition: ((id: string) => ReturnType<Supervisor['onNotificationDisposed']>) | null = null;
    const harness = await boot('board-test-token', {
      onNotificationDisposition: (id) => (disposition === null ? undefined : disposition(id)),
    });
    const registryTap: { listener: ((envelope: AgentEventEnvelope) => void) | null } = { listener: null };
    let spawnCalls = 0;
    const registry: SupervisorRegistry = {
      onAgentEvent: (listener) => {
        registryTap.listener = listener;
        return () => { registryTap.listener = null; };
      },
      getHandle: () => null,
      quarantineHandle: () => {},
      spawn: async () => {
        spawnCalls += 1;
        throw new Error('pre-spawn notification failure must prevent spawn');
      },
      disposeHandle: async () => {},
    };
    const supervisor = new Supervisor({
      config: { enabled: true, turnSilenceMs: 60_000, restartWindowMs: 600_000, maxRestarts: 3, restartBackoffMs: 1_000 },
      registry,
      ledger: harness.api,
      notifications: harness.notifications,
      tickMs: 5_000,
    });
    disposition = bindSupervisorNotificationDisposition(supervisor);
    const originalPost = harness.notifications.post.bind(harness.notifications);
    harness.notifications.post = ((input: Parameters<NotificationCenter['post']>[0]) => {
      if (input.kind === 'supervision.restart') throw new Error('restart notice unavailable');
      return originalPost(input);
    }) as typeof harness.notifications.post;
    try {
      supervisor.start();
      harness.api.addJob({ id: 'pre-spawn-rearm-job', repo: 'fixture', title: 'pre-spawn re-arm failure' });
      harness.api.setJobStatus('pre-spawn-rearm-job', 'working');
      harness.api.registerAgent({ id: 'pre-spawn-rearm-agent', role: 'minion', jobId: 'pre-spawn-rearm-job' });
      registryTap.listener?.({ agentId: 'pre-spawn-rearm-agent', role: 'minion', sessionFile: null, phase: 'spawned' });
      const internals = supervisor as unknown as { agents: Map<string, unknown>; tripBreaker(agent: unknown): void };
      const agent = internals.agents.get('pre-spawn-rearm-agent');
      if (agent === undefined) throw new Error('supervisor did not adopt the fixture agent');
      internals.tripBreaker(agent);
      const stop = harness.api.listNotifications({ limit: 50 }).find(
        (row) => row.agentId === 'pre-spawn-rearm-agent' && row.kind === 'supervision.breaker',
      );
      if (stop === undefined) throw new Error('supervisor did not post the breaker control');

      const response = await postJson(
        harness.port,
        `/api/notifications/${encodeURIComponent(stop.id)}/disposition`,
        'board-test-token',
        { detail: 'retry after the restart notice failure' },
      );
      expect(response).toMatchObject({ status: 200, body: { rearm: 'accepted' } });
      expect(harness.api.getNotification(stop.id)?.resolvedAt).not.toBeNull();
      await vi.waitFor(() =>
        expect(supervisor.viewFor('pre-spawn-rearm-agent')).toMatchObject({ state: 'stopped', breakerOpen: true }),
      );
      expect(spawnCalls).toBe(0);
      const retryControl = harness.api.listNotifications({ limit: 50, unackedOnly: true }).find(
        (row) => row.agentId === 'pre-spawn-rearm-agent' && row.kind === 'supervision.rearm-fenced',
      );
      expect(retryControl).toMatchObject({ routing: 'action-required', ackedAt: null, resolvedAt: null });
      expect(retryControl?.id).not.toBe(stop.id);
      expect(harness.api.latestSupervisionEvent('pre-spawn-rearm-agent')?.kind).toBe('supervision.rearm-fenced');
    } finally {
      supervisor.dispose();
      await harness.close();
    }
  });

  it('an alert that re-arms nothing reports the record-only outcome (rearmed: false)', async () => {
    const { port, api, close } = await boot('board-test-token', {
      onNotificationDisposition: () => ({ ok: true, rearmed: false }),
    });
    try {
      api.recordNotification({
        id: 'machine-unbound',
        kind: 'supervision.hang',
        routing: 'action-required',
        severity: 'error',
        title: 'Already resumed lane',
        detail: 'no stopped breaker is bound here',
      });
      const res = await postJson(port, '/api/notifications/machine-unbound/disposition', 'board-test-token', {
        detail: 'verified the lane resumed',
      });
      expect(res).toMatchObject({ status: 200, body: { rearm: 'not_applicable' } });
      expect((res.body as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
    } finally {
      await close();
    }
  });

  it('a blank disposition detail is refused BEFORE the guarded hook can consume the control', async () => {
    const hookCalls: string[] = [];
    const { port, api, close } = await boot('board-test-token', {
      onNotificationDisposition: (id) => {
        hookCalls.push(id);
        return { ok: true, rearmed: true };
      },
    });
    try {
      api.recordNotification({
        id: 'machine-blank-detail',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Stopped',
        detail: 'breaker open',
      });
      const res = await postJson(port, '/api/notifications/machine-blank-detail/disposition', 'board-test-token', {
        detail: '   ',
      });
      expect(res).toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect(hookCalls).toEqual([]);
      expect(api.getNotification('machine-blank-detail')?.resolvedAt).toBeNull();
    } finally {
      await close();
    }
  });

  it('a throwing re-arm fails LOUD (502) and never records the disposition', async () => {
    const { port, api, close } = await boot('board-test-token', {
      onNotificationDisposition: () => {
        throw new Error('supervisor unavailable');
      },
    });
    try {
      api.recordNotification({
        id: 'machine-fail',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped',
        detail: 'breaker open',
      });
      const res = await postJson(port, '/api/notifications/machine-fail/disposition', 'board-test-token', { detail: 'try' });
      // An Error is named by its message, with no name prefix — in the answer and its record.
      expect(res).toMatchObject({ status: 502, body: { error: 'rearm_failed', detail: 'supervisor unavailable' } });
      expect(api.getNotification('machine-fail')?.resolvedAt).toBeNull();
      expect(api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.rearm-failed').map((event) => event.payload))
        .toEqual([{ id: 'machine-fail', error: 'supervisor unavailable' }]);
    } finally {
      await close();
    }
    // A re-arm failure with no text, or one that cannot print, is still a typed 502 that names it so.
    for (const [thrown, named] of [
      [Object.assign(new Error(''), { toString: () => '' }), 'an error with no text'],
      [{ toString: () => { throw new Error('no'); } }, 'an error that cannot be printed'],
      // An Error whose message itself cannot be read is named the same way.
      [Object.defineProperty(new Error('x'), 'message', { get: () => { throw new Error('no'); } }), 'an error that cannot be printed'],
      // A message that is no string is still printed, and a long one is cut on code points.
      [Object.assign(new Error('x'), { message: 5 }), '5'],
      [new Error(`${'y'.repeat(499)}\u{1F600}tail`), `${'y'.repeat(499)}\u{1F600}`],
    ] as const) {
      const failing = await boot('board-test-token', { onNotificationDisposition: () => { throw thrown; } });
      try {
        failing.api.recordNotification({ id: 'machine-silent', kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Lane stopped', detail: 'breaker open' });
        expect(await postJson(failing.port, '/api/notifications/machine-silent/disposition', 'board-test-token', { detail: 'try' }), named)
          .toMatchObject({ status: 502, body: { error: 'rearm_failed', detail: named } });
        // The ledger records the same text the answer gives.
        expect(failing.api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.rearm-failed').map((event) => event.payload), named)
          .toEqual([{ id: 'machine-silent', error: named }]);
      } finally {
        await failing.close();
      }
    }
    // A record that cannot be written is said, never a lost answer.
    const unrecorded = await boot('board-test-token', { onNotificationDisposition: () => { throw new Error('supervisor unavailable'); } });
    try {
      unrecorded.api.recordNotification({ id: 'machine-unrecorded', kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'Lane stopped', detail: 'breaker open' });
      const append = unrecorded.api.appendCustomEvent.bind(unrecorded.api);
      const failingAppend = vi.spyOn(unrecorded.api, 'appendCustomEvent').mockImplementation((input) => {
        if (input.kind === 'notification.rearm-failed') throw new Error('ledger full');
        return append(input);
      });
      try {
        expect(await postJson(unrecorded.port, '/api/notifications/machine-unrecorded/disposition', 'board-test-token', { detail: 'try' }))
          .toMatchObject({ status: 502, body: { error: 'rearm_failed', detail: 'supervisor unavailable (and that could not be recorded in the ledger)' } });
      } finally { failingAppend.mockRestore(); }
    } finally {
      await unrecorded.close();
    }
  });

  it('without a supervisor hook a machine disposition still records (rearm not_applicable)', async () => {
    const { port, api, close } = await boot('board-test-token');
    try {
      api.recordNotification({
        id: 'machine-plain',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped',
        detail: 'breaker open',
      });
      const res = await postJson(port, '/api/notifications/machine-plain/disposition', 'board-test-token', { detail: 'ok' });
      expect(res).toMatchObject({ status: 200, body: { rearm: 'not_applicable' } });
      expect((res.body as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
    } finally {
      await close();
    }
  });

  it('a marked card travels end to end: posted with Gru\'s pick, shown on the board with it, and answered against the echo', async () => {
    const { port, api, close } = await boot('board-test-token');
    try {
      const decision = {
        question: 'Send the payment retry fix?',
        context: 'The fix is ready and changes how failed payments are retried.',
        recommendation: 'Send it; the retry loop loses payments today.',
        recommendedOption: 'send',
        ifNothing: 'If you do nothing, failed payments keep being retried the old way.',
        reservedClass: 'scope-design',
        whyNotDelegable: 'It changes agreed payment behavior.',
        options: [
          { id: 'send', label: 'Send the fix', consequence: 'Gru starts it and reports back.' },
          { id: 'hold', label: 'Hold it', consequence: 'Nothing changes.' },
        ],
        discussion: false,
      };
      const path = '/api/notifications/needs-owner';
      const body = { title: 'The payment retry fix is ready', detail: 'evidence: retry-loop trace', decision };
      // A mark that names no option, and a mark on the no-preference form,
      // are refused at the route with nothing stored.
      for (const bad of [
        { ...decision, recommendedOption: 'first' },
        { ...decision, recommendation: 'No recommendation — either choice is fine, because both are safe.' },
      ]) {
        expect((await postJson(port, path, 'board-test-token', { ...body, decision: bad })).status).toBe(400);
      }
      expect(api.listNotifications({ limit: 10 })).toHaveLength(0);
      const created = await postJson(port, path, 'board-test-token', body);
      expect(created.status).toBe(201);
      const row = created.body as { id: string; decision: { recommendedOption?: string } };
      expect(row.decision.recommendedOption).toBe('send');
      // The board snapshot — what the browser renders — carries the mark.
      const board = await getJson(port, '/api/board', 'board-test-token');
      const shown = (board.body as { notifications: { id: string; decision: Record<string, unknown> | null }[] }).notifications.find(
        (entry) => entry.id === row.id,
      );
      expect(shown?.decision?.['recommendedOption']).toBe('send');
      // An echo that lost the mark is not the decision that was displayed.
      const { recommendedOption: _lost, ...unmarked } = shown!.decision!;
      void _lost;
      expect(
        await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', { optionId: 'hold', by: 'web', expectedDecision: unmarked }),
      ).toMatchObject({ status: 409, body: { code: 'decision_changed' } });
      // The echo the browser actually sends (the displayed decision, whole)
      // records the choice — and the owner may choose against the pick.
      const decided = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
        optionId: 'hold', by: 'web', expectedDecision: shown!.decision,
      });
      expect(decided).toMatchObject({ status: 200, body: { decidedOption: 'hold' } });
    } finally {
      await close();
    }
  });

  it('the discussion bridge attaches agreed options, records nothing, and the typed path then settles', async () => {
    const { port, api, close } = await boot('board-test-token');
    try {
      const created = await postJson(port, '/api/notifications/needs-owner', 'board-test-token', {
        title: 'Which shape should the dashboard take?',
        detail: 'Talk it through with Gru before a choice is recorded',
        decision: {
          question: 'Which shape should the dashboard take?',
          context: 'The discussion has not converged on a concrete option.',
          recommendation: 'No recommendation — either choice is fine, because the shapes differ only in layout.',
          ifNothing: 'If you do nothing, the dashboard keeps its current layout.',
          reservedClass: 'scope-design',
          whyNotDelegable: 'It changes the agreed product scope.',
          options: [],
          discussion: true,
        },
      });
      expect(created.status).toBe(201);
      const row = created.body as { id: string; decision: Record<string, unknown> };
      // No option exists yet: the typed path cannot invent an approval.
      expect(
        (await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
          optionId: 'go', expectedDecision: row.decision,
        })).status,
      ).toBe(400);
      // The attach path carries no mark of its own: a body that sends one is
      // refused loudly, never silently ignored, and nothing is attached.
      const marked = await postJson(port, `/api/notifications/${row.id}/decision-options`, 'board-test-token', {
        options: [{ id: 'go', label: 'Go with shape A', consequence: 'Gru commissions shape A.' }],
        recommendedOption: 'go',
        by: 'gru',
      });
      expect(marked).toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect((marked.body as { detail: string }).detail).toContain('decision-options takes no recommendedOption');
      expect(api.getNotification(row.id)?.decision?.options).toEqual([]);
      const attached = await postJson(port, `/api/notifications/${row.id}/decision-options`, 'board-test-token', {
        options: [
          { id: 'go', label: 'Go with shape A', consequence: 'Gru commissions shape A.' },
          { id: 'stop', label: 'Stop here', consequence: 'Nothing moves.' },
        ],
        by: 'gru',
      });
      expect(attached).toMatchObject({ status: 200, body: { decidedAt: null, resolvedAt: null } });
      expect((attached.body as { decision: { options: readonly unknown[] } }).decision.options).toHaveLength(2);
      const staleDisplayedDecision = (attached.body as { decision: Record<string, unknown> }).decision;
      const refreshed = await postJson(port, `/api/notifications/${row.id}/decision-options`, 'board-test-token', {
        options: [
          { id: 'go', label: 'Go with shape B', consequence: 'Gru commissions shape B.' },
          { id: 'stop', label: 'Stop here', consequence: 'Nothing moves.' },
        ],
        by: 'gru',
      });
      expect(refreshed.status).toBe(200);
      const currentDisplayedDecision = (refreshed.body as { decision: Record<string, unknown> }).decision;
      const staleChoice = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
        optionId: 'go', by: 'web', expectedDecision: staleDisplayedDecision,
      });
      expect(staleChoice).toMatchObject({ status: 409, body: { error: 'decision_refused', code: 'decision_changed' } });
      expect(api.getNotification(row.id)).toMatchObject({
        decidedAt: null,
        decision: { options: [
          { id: 'go', label: 'Go with shape B' },
          { id: 'stop', label: 'Stop here' },
        ] },
      });
      // Attaching options records NO choice: follow-through stays refused
      // until the owner decides.
      expect(
        (await postJson(port, `/api/notifications/${row.id}/disposition`, 'board-test-token', { detail: 'premature' })).status,
      ).toBe(409);
      const events = api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.decision-options');
      expect(events).toHaveLength(2);
      expect(events[0]?.payload).toMatchObject({ id: row.id, by: 'gru', option_ids: ['go', 'stop'] });
      const decided = await postJson(port, `/api/notifications/${row.id}/decision`, 'board-test-token', {
        optionId: 'go', by: 'web', expectedDecision: currentDisplayedDecision,
      });
      expect(decided).toMatchObject({ status: 200, body: { decidedOption: 'go', resolvedAt: null } });
      expect((await postJson(port, `/api/notifications/${row.id}/disposition`, 'board-test-token', { detail: 'executed' })).status).toBe(200);
      // Refusal shapes: a typed (non-discussion) decision keeps its
      // producer-authored options; malformed/empty lists and unknown rows
      // are refused without touching anything.
      const typed = await postJson(port, '/api/notifications/needs-owner', 'board-test-token', {
        title: 'Typed decision',
        detail: 'producer-authored options',
        decision: {
          question: 'Which shape should the dashboard take?',
          context: 'The two shapes differ only in layout.',
          recommendation: 'Take the first shape.',
          ifNothing: 'If you do nothing, the dashboard keeps its current layout.',
          reservedClass: 'scope-design',
          whyNotDelegable: 'W',
          options: [{ id: 'one', label: 'One', consequence: 'c' }],
          discussion: false,
        },
      });
      const typedId = (typed.body as { id: string }).id;
      const replaced = await postJson(port, `/api/notifications/${typedId}/decision-options`, 'board-test-token', {
        options: [{ id: 'two', label: 'Two', consequence: 'c' }],
      });
      expect(replaced).toMatchObject({ status: 409, body: { code: 'not_discussion' } });
      expect(api.getNotification(typedId)?.decision?.options.map((option) => option.id)).toEqual(['one']);
      expect(
        (await postJson(port, '/api/notifications/missing/decision-options', 'board-test-token', {
          options: [{ id: 'two', label: 'Two', consequence: 'c' }],
        })).status,
      ).toBe(404);
      // A needs-owner row with NO typed decision refuses the bridge with
      // the documented typed code.
      api.recordNotification({
        id: 'notice-without-decision',
        kind: 'port-squat',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Port occupied',
        detail: 'bind refused',
      });
      const noDecision = await postJson(port, '/api/notifications/notice-without-decision/decision-options', 'board-test-token', {
        options: [{ id: 'two', label: 'Two', consequence: 'c' }],
      });
      expect(noDecision).toMatchObject({ status: 409, body: { code: 'no_decision' } });
      expect(
        (await postJson(port, `/api/notifications/${typedId}/decision-options`, 'board-test-token', { options: [] })).status,
      ).toBe(400);
      expect(
        (await postJson(port, `/api/notifications/${typedId}/decision-options`, 'board-test-token', {
          options: [{ id: 'BAD', label: 'x', consequence: 'c' }],
        })).status,
      ).toBe(400);
    } finally {
      await close();
    }
  });

  it('a named close-stop action closes a jobless stopped breaker alert and answers rearm: closed (#561)', async () => {
    const hookCalls: { id: string; detail: string; action: 'close-stop' | undefined }[] = [];
    const { port, api, notifications, close } = await boot('board-test-token', {
      onNotificationDisposition: (id, detail, action) => {
        hookCalls.push({ id, detail, action });
        if (id === 'jobless-close-refused') return { ok: false, reason: 'the stopped agent still holds a live handle or is restarting' };
        return action === 'close-stop' ? { ok: true, rearmed: false, closed: true } : { ok: true, rearmed: true };
      },
    });
    try {
      api.recordNotification({
        id: 'jobless-close',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped: restart ladder tripped',
        detail: 'breaker open',
        agentId: 'jobless-close-agent',
      });
      // Present-but-empty is NOT "omitted", and only one action exists: both
      // are refused at the boundary, before the guarded hook can act.
      for (const action of ['', 'close']) {
        const invalid = await postJson(port, '/api/notifications/jobless-close/disposition', 'board-test-token', { detail: 'close it', action });
        expect(invalid, action).toMatchObject({ status: 400, body: { error: 'invalid_action' } });
      }
      expect(await postJson(port, '/api/notifications/jobless-close/disposition', 'board-test-token', { detail: 'close it', action: 7 }))
        .toMatchObject({ status: 400, body: { error: 'invalid_action' } });
      expect(hookCalls).toEqual([]);
      expect(api.getNotification('jobless-close')).toMatchObject({ resolvedAt: null, ackedAt: null });
      // The action is action-required-only: a needs-owner row records owner
      // follow-through and never consults the hook.
      notifications.post({ id: 'owner-action-row', kind: 'port-squat', routing: 'needs-owner', severity: 'error', title: 'Port occupied', detail: 'bind refused' });
      expect(await postJson(port, '/api/notifications/owner-action-row/disposition', 'board-test-token', { detail: 'close it', action: 'close-stop' }))
        .toMatchObject({ status: 400, body: { error: 'invalid_action' } });
      expect(hookCalls).toEqual([]);
      // The close: the hook is consulted with the named action, the alert is
      // resolved, and the answer names the closure (never a re-arm).
      const closed = await postJson(port, '/api/notifications/jobless-close/disposition', 'board-test-token', {
        detail: 'closed: the stop has no lane to resume',
        action: 'close-stop',
      });
      expect(closed).toMatchObject({ status: 200, body: { rearm: 'closed', resolvedBy: 'gru' } });
      expect((closed.body as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
      expect(hookCalls).toEqual([{ id: 'jobless-close', detail: 'closed: the stop has no lane to resume', action: 'close-stop' }]);
      // A retried disposition on the resolved row is the idempotent record:
      // the hook is only consulted for unresolved rows.
      expect(await postJson(port, '/api/notifications/jobless-close/disposition', 'board-test-token', { detail: 'again', action: 'close-stop' }))
        .toMatchObject({ status: 200, body: { rearm: 'not_applicable' } });
      expect(hookCalls).toHaveLength(1);
      // Without a named action the ordinary guarded re-arm is unchanged.
      api.recordNotification({
        id: 'ordinary-rearm',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped: restart ladder tripped',
        detail: 'breaker open',
        agentId: 'ordinary-rearm-agent',
      });
      expect(await postJson(port, '/api/notifications/ordinary-rearm/disposition', 'board-test-token', { detail: 'resume the lane' }))
        .toMatchObject({ status: 200, body: { rearm: 'accepted' } });
      expect(hookCalls.at(-1)).toEqual({ id: 'ordinary-rearm', detail: 'resume the lane', action: undefined });
      // A refused close keeps the alert open and its ledger refusal names the
      // action, so it is distinguishable from a refused re-arm.
      api.recordNotification({
        id: 'jobless-close-refused',
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Lane stopped: restart ladder tripped',
        detail: 'breaker open',
        agentId: 'jobless-close-refused-agent',
      });
      const refused = await postJson(port, '/api/notifications/jobless-close-refused/disposition', 'board-test-token', {
        detail: 'close it',
        action: 'close-stop',
      });
      expect(refused).toMatchObject({ status: 409, body: { error: 'rearm_refused', code: 'rearm_refused' } });
      expect(api.getNotification('jobless-close-refused')).toMatchObject({ resolvedAt: null, ackedAt: null });
      expect(hookCalls.at(-1)).toEqual({ id: 'jobless-close-refused', detail: 'close it', action: 'close-stop' });
      const refusals = api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.rearm-refused');
      expect(refusals).toHaveLength(1);
      expect(refusals[0]!.payload).toMatchObject({ id: 'jobless-close-refused', action: 'close-stop' });
    } finally {
      await close();
    }
  });

  it('the production supervisor binding carries close-stop through to a durable closure (#561)', async () => {
    let disposition:
      | ((notificationId: string, detail?: string, action?: 'close-stop') => ReturnType<Supervisor['onNotificationDisposed']>)
      | null = null;
    const harness = await boot('board-test-token', {
      onNotificationDisposition: (id, detail, action) => (disposition === null ? undefined : disposition(id, detail, action)),
    });
    let spawnCalls = 0;
    const registry: SupervisorRegistry = {
      onAgentEvent: () => () => {},
      getHandle: () => null,
      quarantineHandle: () => {},
      spawn: async () => {
        spawnCalls += 1;
        throw new Error('a closed stop must never spawn');
      },
      disposeHandle: async () => {},
    };
    const supervisor = new Supervisor({
      config: { enabled: true, turnSilenceMs: 60_000, restartWindowMs: 600_000, maxRestarts: 3, restartBackoffMs: 1_000 },
      registry,
      ledger: harness.api,
      notifications: harness.notifications,
      tickMs: 5_000,
    });
    disposition = bindSupervisorNotificationDisposition(supervisor);
    try {
      // A jobless durable stop with its open control, hydrated but unadopted.
      harness.api.registerAgent({ id: 'jobless-route-agent', role: 'minion' });
      harness.api.appendCustomEvent({ kind: 'supervision.breaker', agentId: 'jobless-route-agent', payload: { reason: 'crash loop', restarts: 2 } });
      const stop = harness.notifications.post({
        kind: 'supervision.breaker',
        routing: 'action-required',
        severity: 'error',
        title: 'Crash-loop breaker tripped: agent jobless-route-agent stopped',
        detail: 'breaker open',
        agentId: 'jobless-route-agent',
      });
      supervisor.start();
      expect(supervisor.viewFor('jobless-route-agent')).toMatchObject({ state: 'stopped', breakerOpen: true });
      const response = await postJson(harness.port, `/api/notifications/${encodeURIComponent(stop.id)}/disposition`, 'board-test-token', {
        detail: 'closed: the stop has no lane to resume',
        action: 'close-stop',
      });
      expect(response).toMatchObject({ status: 200, body: { rearm: 'closed', resolvedBy: 'gru' } });
      expect(harness.api.getNotification(stop.id)?.resolvedAt).not.toBeNull();
      const closed = harness.api.listEvents({ limit: 200 }).filter((event) => event.kind === 'supervision.stop-closed');
      expect(closed).toHaveLength(1);
      expect(closed[0]!.payload).toMatchObject({ notification_id: stop.id });
      expect(supervisor.viewFor('jobless-route-agent')).toBeNull();
      expect(spawnCalls).toBe(0);
    } finally {
      supervisor.dispose();
      await harness.close();
    }
  });
});
