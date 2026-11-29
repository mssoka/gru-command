import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardEngine } from '../src/board/engine.js';
import { createBoardServer, type BoardServer } from '../src/board/server.js';
import { loadConfig, type Role } from '../src/config.js';
import { DecisionRuntime } from '../src/decisions/runtime.js';
import { observeTerminalJobDirective, surfaceDirectiveRecovery } from '../src/dispatch/directive-progress.js';
import {
  createOwnerApprovalService,
  DIRECTIVE_ABANDON_CARD_KIND,
  isTransientCardPostFailure,
  OWNER_APPROVAL_RECONCILE_INTERVAL_MS,
  OWNER_APPROVAL_UNHOSTED_REASON,
  ownerApprovalReasonPrefix,
  withdrawUnhostedOwnerApprovals,
  type OwnerApprovalService,
  type OwnerApprovalServiceDeps,
  type OwnerApprovalStep,
} from '../src/dispatch/owner-approvals.js';
import { resolveGitCommit } from '../src/dispatch/perkins-review/artifacts.js';
import { WaveRunner } from '../src/dispatch/perkins.js';
import { DispatchService } from '../src/dispatch/service.js';
import { createDispatchServer, type DispatchServer } from '../src/dispatch/server.js';
import type { DirectiveRegistry } from '../src/dispatch/fix-directive.js';
import type { WorktreeLane } from '../src/dispatch/worktree-port.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type NotificationRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { producerWithdrawable } from '../src/ledger/notification-decision.js';
import {
  OWNER_APPROVAL_CARD_KIND,
  OWNER_APPROVAL_HISTORY_SQL,
  OWNER_APPROVAL_KINDS,
  OWNER_APPROVAL_MAX_ATTEMPTS,
  OWNER_APPROVAL_REASON_MAX_CHARS,
  OWNER_APPROVAL_STATES,
} from '../src/ledger/owner-approvals.js';
import { ownerAttentionFor, producerFollowsDecisionThrough, requiresTypedDecision } from '../src/notifications/attention.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { PacingGate } from '../src/runtime/pacing.js';
import { redactCredentials } from '../src/redaction.js';
import type { AgentHandle, SpawnOptions } from '../src/runtime/types.js';
import { TranscriptService } from '../src/transcripts/service.js';
import { historicalLiveRequest, seededLiveRequest } from './helpers/directive-fixtures.js';
import { bindOriginalRebriefSdkOwner } from './helpers/directive-native-fixture.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { originHeadProbe } from './helpers/pr-head-probe.js';

/**
 * Owner approval of abandonment (#523).
 *
 * The owner answers one FOR YOU card; the server carries out the native owner
 * abandonment. Proven here through the REAL dispatch HTTP surface, the REAL
 * board decision route, the REAL LedgerApi on a temp database and real git
 * fixture lanes: proposal answers, every card field, every state and refusal
 * code, the fresh-fence revalidation, crash-safe reconcile windows, bounded
 * retry and both text surfaces. No provider, no live spawn, no production
 * path.
 *
 * Every behavioral test's FIRST assertion is about the request itself — the
 * only fact the owner delegated: abandoned, or untouched.
 */

const TOKEN = 'test-token-owner-approvals';

const cleanupDirs: string[] = [];
const cleanupRepos: FixtureRepo[] = [];
const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.close();
  while (cleanupRepos.length > 0) cleanupRepos.pop()!.cleanup();
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface IntervalState {
  fn: (() => void) | null;
  period: number | null;
  started: number;
  cleared: number;
}

interface Harness {
  readonly dir: string;
  readonly port: number;
  readonly ledger: LedgerApi;
  readonly db: LedgerDb;
  readonly bus: EventBus;
  readonly notifications: NotificationCenter;
  readonly worktrees: InMemoryWorktreePort;
  readonly server: DispatchServer;
  readonly board: BoardServer;
  readonly interval: IntervalState;
  /** The dispatch server's owner-approval surface, always the current service. */
  readonly service: { current: OwnerApprovalService };
  readonly spawns: { role: Role; options: SpawnOptions | undefined }[];
  /** A fresh service over the same ledger (the "restart"): stops the old one. */
  restart(options?: BootOptions): OwnerApprovalService;
  close(): Promise<void>;
}

interface BootOptions {
  /** Steps whose completion throws — a crash stand-in after the durable write. */
  readonly crashAt?: readonly OwnerApprovalStep[];
  /** Do not start the service (no bus subscription, no interval). */
  readonly startService?: boolean;
  /** Host the routes on the dispatch server (default true). */
  readonly host?: boolean;
  /** Replace the notification write path (a card post that throws). */
  readonly notifications?: Pick<NotificationCenter, 'post'>;
  readonly workerGate?: PacingGate;
  readonly pendingProducerBlockers?: (jobId: string) => readonly string[];
  /** The execution seam: makes the native owner abandonment throw (A9/F6). */
  readonly abandonment?: NonNullable<OwnerApprovalServiceDeps['abandonment']>;
}

async function boot(options: BootOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-owner-approvals-'));
  cleanupDirs.push(dir);
  writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  mkdirSync(join(dir, 'wtroot'));
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const notifications = new NotificationCenter({ ledger, bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
  const spawns: { role: Role; options: SpawnOptions | undefined }[] = [];
  const spawner = async (role: Role, spawnOptions?: SpawnOptions): Promise<AgentHandle> => {
    spawns.push({ role, options: spawnOptions });
    throw new Error('owner approvals must never spawn or prompt');
  };
  const dispatch = new DispatchService({ ledger, worktrees, spawner });
  const wave = new WaveRunner({
    ledger,
    worktrees,
    spawner,
    bus,
    poster: { async post(): Promise<never> { throw new Error('owner approvals must never post a review'); } },
    reviewArtifactRoot: join(dir, 'reviews'),
    prHeadProbe: originHeadProbe(),
  });
  const registry: DirectiveRegistry = {
    getHandle: () => null,
    spawn: (role, spawnOptions) => spawner(role, spawnOptions),
    disposeHandle: async () => {},
  };
  const interval: IntervalState = { fn: null, period: null, started: 0, cleared: 0 };
  const service: { current: OwnerApprovalService } = { current: undefined as unknown as OwnerApprovalService };
  const workerGate = options.workerGate;
  const pendingProducerBlockers = options.pendingProducerBlockers ?? (() => []);

  const makeService = (overrides: BootOptions = {}): OwnerApprovalService => {
    const crashAt = overrides.crashAt ?? options.crashAt ?? [];
    const gate = overrides.workerGate ?? workerGate;
    return createOwnerApprovalService({
      ledger,
      notifications: overrides.notifications ?? options.notifications ?? notifications,
      bus,
      worktrees,
      ...(gate === undefined ? {} : { workerGate: gate }),
      pendingProducerBlockers: overrides.pendingProducerBlockers ?? pendingProducerBlockers,
      log: () => {},
      setInterval: ((fn: () => void, ms?: number) => {
        interval.fn = fn;
        interval.period = ms ?? null;
        interval.started += 1;
        return 1 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setInterval,
      clearInterval: ((() => {
        interval.cleared += 1;
        return undefined;
      }) as unknown) as typeof clearInterval,
      ...(crashAt.length > 0 ? { afterStep: (step: OwnerApprovalStep) => {
        if (crashAt.includes(step)) throw new Error(`fixture crash after ${step}`);
      } } : {}),
      ...((overrides.abandonment ?? options.abandonment) === undefined ? {} : { abandonment: (overrides.abandonment ?? options.abandonment)! }),
    });
  };

  service.current = makeService();
  const decisions = new DecisionRuntime(cfg.decisions, {
    instanceDir: cfg.instanceDir,
    env: { GRU_COMMAND_HOME: cfg.instanceDir },
    home: '/home/tester',
    watchConfig: false,
  });
  const board = createBoardServer({
    config: cfg,
    engine: new BoardEngine({ ledger, bus }),
    ledger,
    transcripts: new TranscriptService(join(dir, 'sessions'), { ledger }),
    bus,
    notifications,
    decisionsStatus: () => decisions.status(),
    onDecisionsRecheck: () => decisions.recheck(),
    pushDebounceMs: 10,
  });
  const server = createDispatchServer({
    config: cfg,
    dispatch,
    wave,
    ledger,
    pendingProducerBlockers,
    silasOps: { registry, worktrees, notifications },
    ...(options.host === false ? {} : {
      ownerApprovals: { handle: (req, res, path) => service.current.handle(req, res, path) },
    }),
  });
  const http: HttpServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (server.requestHook(req, res, path)) return;
    if (board.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end();
  });
  board.attach(http);
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  const port = (http.address() as AddressInfo).port;

  const harness: Harness = {
    dir,
    port,
    ledger,
    db,
    bus,
    notifications,
    worktrees,
    server,
    board,
    interval,
    service,
    spawns,
    restart(restartOptions: BootOptions = {}): OwnerApprovalService {
      service.current.stop();
      service.current = makeService(restartOptions);
      return service.current;
    },
    close: async () => {
      service.current.stop();
      server.dispose();
      await board.dispose();
      decisions.dispose();
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
      db.close();
    },
  };
  harnesses.push(harness);
  if (options.startService !== false) service.current.start();
  return harness;
}

async function call(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      connection: 'close',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function field<T>(json: unknown, key: string): T {
  if (typeof json !== 'object' || json === null) throw new Error(`no json for field ${key}`);
  return (json as Record<string, unknown>)[key] as T;
}

const REASON = 'original producer custody cannot be established';

function proposalBody(requestId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'directive-abandon', request_id: requestId, reason: REASON, by: 'gru', idempotency_key: `key-${requestId}`, ...overrides };
}

async function propose(h: Harness, requestId: string, overrides: Record<string, unknown> = {}): Promise<{ status: number; json: unknown }> {
  return call(h.port, 'POST', '/api/owner-approvals', proposalBody(requestId, overrides));
}

/** Every owner-approval card posted so far, of any owner-reserved action. */
function approvalCards(h: Harness): readonly NotificationRecord[] {
  const kinds: readonly string[] = Object.values(OWNER_APPROVAL_CARD_KIND);
  return h.ledger.listNotifications({ limit: 500 }).filter((row) => kinds.includes(row.kind));
}

function approvalCard(h: Harness, notificationId: string): NotificationRecord {
  const card = h.ledger.getNotification(notificationId);
  if (card === null) throw new Error(`no owner-approval card ${notificationId}`);
  return card;
}

/** One recorded choice through the board's real decision route. */
async function decide(h: Harness, cardId: string, optionId: string, by?: string): Promise<{ status: number; json: unknown }> {
  const card = h.ledger.getNotification(cardId);
  if (card === null || card.decision === null) throw new Error(`no decidable card ${cardId}`);
  return call(h.port, 'POST', `/api/notifications/${encodeURIComponent(cardId)}/decision`, {
    optionId,
    ...(by === undefined ? {} : { by }),
    expectedDecision: card.decision,
  });
}

/** The approval a proposal answered with. */
function createdApproval(response: { status: number; json: unknown }): Record<string, unknown> {
  return field<Record<string, unknown>>(response.json, 'approval');
}

function eventsOfKind(h: Harness, kind: string): readonly { readonly seq: number; readonly payload: Record<string, unknown> }[] {
  return h.ledger.listEvents({ limit: 1_000 })
    .filter((event) => event.kind === kind)
    .map((event) => ({ seq: event.seq, payload: (event.payload ?? {}) as Record<string, unknown> }));
}

function countEvents(h: Harness, kind: string): number {
  return eventsOfKind(h, kind).length;
}

function abandonmentEvents(h: Harness): readonly { readonly seq: number; readonly payload: Record<string, unknown> }[] {
  return eventsOfKind(h, 'silas.directive-abandoned');
}

/** The request's state as the readback names it, for the "request first" assertions. */
function requestState(h: Harness, requestId: string): string | null {
  const row = h.ledger.getDirective(requestId);
  return row === null ? null : row.abandonedAt !== null ? 'abandoned' : row.state;
}

/** The one card kind's resolution event detail. */
function resolutionDetail(h: Harness, cardId: string): unknown {
  const resolved = eventsOfKind(h, 'notification.resolved').find((event) => event.payload['id'] === cardId);
  return resolved?.payload['detail'];
}

/** The card as the owner's board renders it: the board snapshot's own
 * notification view, not the ledger row and not the resolution event. */
async function boardCardOrNull(h: Harness, cardId: string): Promise<Record<string, unknown> | null> {
  const snapshot = await call(h.port, 'GET', '/api/board');
  expect(snapshot.status).toBe(200);
  return field<Record<string, unknown>[]>(snapshot.json, 'notifications').find((row) => row['id'] === cardId) ?? null;
}

async function boardCard(h: Harness, cardId: string): Promise<Record<string, unknown>> {
  const card = await boardCardOrNull(h, cardId);
  expect(card, `the board shows card ${cardId}`).not.toBeNull();
  return card!;
}

/** Retire a live request the ordinary way (a fixture that only needs "no longer live"). */
function retireLive(h: Harness, requestId: string, lane: WorktreeLane): void {
  const row = h.ledger.getDirective(requestId);
  if (row === null) throw new Error(`no request ${requestId}`);
  const head = resolveGitCommit(lane.path, 'HEAD');
  const authority = h.ledger.directiveCurrentAuthority(row.jobId);
  const obligation = h.ledger.recoveryObligation(row.jobId, 'directive', requestId);
  h.ledger.retireInterruptedDirective({ requestId, expectedJobId: row.jobId, expectedState: row.state as 'dispatching' | 'admitted',
    expectedPayloadHash: row.payloadHash, expectedHead: head, expectedGeneration: obligation?.generation ?? null,
    expectedPlanRevision: obligation?.planRevision ?? null, expectedObligationState: obligation?.state ?? null,
    expectedAuthorityEpoch: authority.authorityEpoch, expectedWorkRevision: authority.workRevision,
    expectedContractSha256: authority.contractSha256, lane: { id: lane.id, resolvedHead: head },
    reason: 'writer ceased; no terminal receipt can exist', by: 'silas-ops' });
}

async function jobLane(h: Harness, jobId: string): Promise<WorktreeLane> {
  const [lane] = await h.worktrees.listWorktrees({ jobId });
  if (lane === undefined) throw new Error(`no lane for ${jobId}`);
  return lane;
}

/** One pending re-brief marker generation whose original producer custody is
 * unknown: a failed original intent on the lane, then an unbound marker pair. */
async function pendingRebriefFixture(
  h: Harness,
  repo: FixtureRepo,
  jobId: string,
): Promise<{ readonly lane: WorktreeLane; readonly markerId: string; readonly payloadHash: string }> {
  const { lane } = await seededLiveRequest(h, repo, jobId, `${jobId}-original`);
  h.ledger.failDirective({ requestId: `${jobId}-original`, reason: 'fixture never dispatched' });
  const markers = h.ledger.beginPendingRebrief({ jobId, note: 'historical unresolved', briefing: 'original approved scope' });
  const marker = markers.find((row) => row.kind === 'silas.rebrief');
  if (marker === undefined) throw new Error(`no re-brief marker for ${jobId}`);
  return { lane, markerId: marker.id, payloadHash: marker.payloadHash };
}

const REBRIEF_REASON = 'original re-brief producer custody cannot be established';

function rebriefProposalBody(markerId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'rebrief-abandon', marker_id: markerId, reason: REBRIEF_REASON, by: 'gru', idempotency_key: `key-${markerId}`, ...overrides };
}

/** The re-brief abandonments recorded so far. */
function rebriefAbandonmentEvents(h: Harness): readonly { readonly seq: number; readonly payload: Record<string, unknown> }[] {
  return eventsOfKind(h, 'silas.rebrief-abandoned');
}

const RECOVERY_REASON = 'explicit narrow owner permission for this exact current approved scope and recorded governing stop';

/** A recovery subject behind a real reserved owner stop: one live directive
 * request (or one pending re-brief marker generation), its unknown-effect
 * debt, the parked job, the suspended owner-decision target, and Gru's
 * recorded transfer that makes that exact stop the owner's to rule on.
 * Mirrors `ownerFixture` in `test/directive-retirement.test.ts`, on the ledger
 * and the real routes, for both recovery subject kinds. */
async function recoveryOwnerFixture(h: Harness, repo: FixtureRepo, tag: string, kind: 'directive' | 'rebrief' = 'directive'): Promise<{
  readonly kind: 'directive' | 'rebrief';
  readonly jobId: string;
  readonly subjectId: string;
  readonly lane: WorktreeLane;
  readonly targetId: string;
  readonly ownerStopCardId: string;
  /** The old `by: "owner"` route base of this subject kind. */
  readonly routePath: string;
  readonly action: (overrides?: Record<string, unknown>) => Promise<Record<string, unknown>>;
}> {
  const jobId = `job-rule-${tag}`;
  const originalId = `req-rule-${tag}`;
  const { lane } = await seededLiveRequest(h, repo, jobId, originalId);
  let subjectId = originalId;
  let payloadHash = h.ledger.getDirective(originalId)?.payloadHash;
  if (kind === 'rebrief') {
    h.ledger.failDirective({ requestId: originalId, reason: 'fixture never dispatched' });
    const markers = h.ledger.beginPendingRebrief({ jobId, note: 'historical unresolved', briefing: 'original approved scope' });
    await bindOriginalRebriefSdkOwner(h.ledger, markers, { cwd: lane.path, dataDir: h.dir, agentId: `${jobId}-original-minion` });
    const marker = h.ledger.listPendingRebriefs({ jobId }).find((row) => row.kind === 'silas.rebrief');
    if (marker === undefined) throw new Error(`no re-brief marker for ${jobId}`);
    subjectId = marker.id;
    payloadHash = marker.payloadHash;
  }
  const routePath = `/api/silas/${kind === 'directive' ? 'directives' : 'rebriefs'}/${subjectId}`;
  const debt = kind === 'directive'
    ? h.ledger.openDirectiveRecoveryDebt(subjectId, 'unknown original effects')
    : h.ledger.openRebriefRecoveryDebt(subjectId, 'unknown original effects');
  h.ledger.setJobStatus(jobId, 'parked');
  const governingStop = h.ledger.latestJobEvent(jobId, 'job.status');
  if (governingStop === null) throw new Error(`no governing stop event for ${jobId}`);
  const target = h.ledger.recordBlockedObservation(jobId, { logicalStep: 'operation', incidentKey: 'reserved-owner-budget',
    category: { kind: 'known', category: 'owner-hold' }, observedAtSeq: governingStop.seq,
    nextAction: { kind: 'owner-decision', decision: 'owner must explicitly authorize the narrow current approved continuation budget' } });
  h.ledger.suspendObligation(target.id, 'real reserved owner stop suspended while parked');
  const ownerStop = h.notifications.postIncident({ kind: `owner-budget.${jobId}`, routing: 'needs-owner', severity: 'error',
    title: 'real reserved owner budget decision', detail: 'owner action required', dedupe: 'active' });
  const transferred = await call(h.port, 'POST', `${routePath}/recover`, {
    by: 'gru', expected_generation: debt.generation, expected_payload_hash: payloadHash,
    expected_head: resolveGitCommit(lane.path, 'HEAD'), expected_epoch: h.ledger.directiveRecoveryEpoch(jobId),
    expected_work_revision: h.ledger.directiveCurrentAuthority(jobId).workRevision,
    expected_contract_sha256: h.ledger.directiveCurrentAuthority(jobId).contractSha256,
    ...(kind === 'rebrief' ? { expected_receipt_evidence_sha256: h.ledger.rebriefReceiptEvidence(subjectId).sha256 } : {}),
    reason: 'reserved owner stop governs the exact preserved recovery subject',
    decision: { kind: 'owner-decision', obligation_id: target.id },
  });
  expect(transferred.status, JSON.stringify(transferred.json)).toBe(200);
  const action = async (overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const readback = await call(h.port, 'GET', routePath);
    expect(readback.status).toBe(200);
    const view = field<ReturnType<LedgerApi['recoveryOwnerReadback']>>(readback.json, 'recovery_owner');
    const transfer = view.transfer;
    if (transfer?.ownerTransfer == null) throw new Error('the fixture transfer did not record an owner target');
    const authority = h.ledger.directiveCurrentAuthority(jobId);
    return {
      recovery_kind: kind,
      subject_id: subjectId,
      expected_transfer_event_seq: transfer.eventSeq,
      expected_transfer_fingerprint: transfer.fingerprint,
      expected_subject_sha256: field<string>(readback.json, 'recovery_subject_sha256'),
      expected_target_generation: transfer.ownerTransfer.target.generation,
      expected_target_plan_revision: transfer.ownerTransfer.target.planRevision,
      expected_lineage_sha256: view.lineageSha256,
      expected_epoch: authority.authorityEpoch,
      expected_head: resolveGitCommit(lane.path, 'HEAD'),
      expected_work_revision: authority.workRevision,
      expected_contract_sha256: authority.contractSha256,
      ...overrides,
    };
  };
  return { kind, jobId, subjectId, lane, targetId: target.id, ownerStopCardId: ownerStop.id, routePath, action };
}

function recoveryProposalBody(
  kind: 'recovery-owner-resolution' | 'recovery-owner-stop',
  action: Record<string, unknown>,
  resolutionId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { kind, ...action, resolution_id: resolutionId, reason: RECOVERY_REASON, by: 'gru',
    idempotency_key: `key-${kind}-${resolutionId}`, ...overrides };
}

/** The one recorded ruling of a recovery subject, by its stable identity. */
function recordedRuling(h: Harness, kind: 'directive' | 'rebrief', subjectId: string, resolutionId: string): { readonly seq: number; readonly fingerprint: string; readonly reason: unknown } | null {
  const event = h.ledger.recoveryOwnerResolution(kind, subjectId, resolutionId);
  if (event === null) return null;
  const payload = event.payload as { readonly fingerprint?: unknown; readonly reason?: unknown };
  if (typeof payload.fingerprint !== 'string') throw new Error('the recorded ruling carries no fingerprint');
  return { seq: event.seq, fingerprint: payload.fingerprint, reason: payload.reason };
}

describe('owner approval of abandonment', () => {
  it('abandons an unknown-custody request as outcome-unknown and closes the card with what happened', async () => {
    const repo = makeFixtureRepo('oa-unknown-custody');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-debt', 'req-debt');
    surfaceDirectiveRecovery({ ledger: h.ledger, notifications: h.notifications }, 'req-debt', 'restart interrupted the writer');
    const debt = h.ledger.recoveryObligation('job-debt', 'directive', 'req-debt')!;
    const proposal = await propose(h, 'req-debt');
    const approval = createdApproval(proposal);
    const id = field<string>(approval, 'id');
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');

    // The request first: the owner's Approve closed it.
    expect(requestState(h, 'req-debt')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(id)).toMatchObject({ state: 'succeeded', attempts: 0 });
    const abandonments = abandonmentEvents(h);
    expect(abandonments).toHaveLength(1);
    expect(abandonments[0]!.payload).toMatchObject({ by: 'owner', reason: `${ownerApprovalReasonPrefix(id)}${REASON}` });
    expect(h.ledger.getOwnerApproval(id)?.auditEventSeq).toBe(abandonments[0]!.seq);
    // What a native /abandon ends: the request's own debt and card.
    expect(h.ledger.getObligation(debt.id)).toMatchObject({ state: 'closed' });
    expect(h.ledger.recoveryObligation('job-debt', 'directive', 'req-debt')).toBeNull();
    expect(h.ledger.findNotificationByKind('silas.directive-unreconciled.req-debt', 'active')).toBeNull();
    // The proposal card closes with the succeeded text.
    const resolved = approvalCard(h, card.id);
    expect(resolved.resolvedAt).not.toBeNull();
    expect(resolved.resolvedBy).toBe('gru');
    expect(resolutionDetail(h, card.id)).toBe(`Abandoned as outcome-unknown (abandonment event seq ${String(abandonments[0]!.seq)}).`);
    // ...and so does the card itself, as the board renders it (#523 F1).
    expect(await boardCard(h, card.id)).toMatchObject({ resolvedBy: 'gru',
      resolutionDetail: `Abandoned as outcome-unknown (abandonment event seq ${String(abandonments[0]!.seq)}).` });
    // Nothing replayed, nothing spawned: no turn, delivery or retirement.
    expect(h.spawns).toEqual([]);
    for (const kind of ['silas.directive-sent', 'job.delivered', 'silas.directive-retired']) {
      expect(countEvents(h, kind), kind).toBe(0);
    }
  });

  it('abandons a live request on a merged job whose lane is gone: the job stays merged and nothing is replayed', async () => {
    const repo = makeFixtureRepo('oa-merged-job');
    cleanupRepos.push(repo);
    const h = await boot();
    const { lane } = await historicalLiveRequest(h, repo, 'job-bound', 'req-bound');
    h.ledger.registerAgent({ id: 'minion-bound', role: 'minion', jobId: 'job-bound', sessionFile: join(h.dir, 'none.jsonl') });
    h.ledger.setAgentState('minion-bound', 'idle');
    const sent = h.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: 'job-bound', payload: { request_id: 'req-bound', minion_id: 'minion-bound' } });
    h.ledger.recordDirectiveAdmission({ requestId: 'req-bound', minionId: 'minion-bound', eventSeq: sent.seq });
    surfaceDirectiveRecovery({ ledger: h.ledger, notifications: h.notifications }, 'req-bound', 'restart interrupted the writer');
    h.ledger.setJobStatus('job-bound', 'in-review');
    h.ledger.setJobStatus('job-bound', 'merged');
    observeTerminalJobDirective({ ledger: h.ledger, notifications: h.notifications } as unknown as Parameters<typeof observeTerminalJobDirective>[0], 'req-bound');
    // The lane is gone: resolveRetirementLane reports it unavailable.
    await h.worktrees.release({ worktreeId: lane.id });
    const proposal = await propose(h, 'req-bound');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');

    expect(requestState(h, 'req-bound')).toBe('abandoned');
    expect(h.ledger.getJob('job-bound')?.status).toBe('merged');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    // Unknown custody as outcome-unknown: no completion, no no-effect, no cessation claim.
    const abandoned = abandonmentEvents(h);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.payload['claims']).toBe('none: no completion, no no-effect, no cessation');
    expect((abandoned[0]!.payload['retirement_refused'] as string[]).join('\n')).toContain('no live lane worktree');
    // The fixture's own admission evidence stands; the approval replays nothing.
    expect(countEvents(h, 'silas.directive-sent')).toBe(1);
    expect(countEvents(h, 'silas.directive-retired')).toBe(0);
    expect(countEvents(h, 'job.delivered')).toBe(0);
    expect(h.ledger.findNotificationByKind('silas.directive-unreconciled.req-bound', 'active')).toBeNull();
  });

  it('a Deny runs nothing and closes the card with the denied text', async () => {
    const repo = makeFixtureRepo('oa-deny');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-deny', 'req-deny');
    const proposal = await propose(h, 'req-deny');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'deny', 'owner')).status).toBe(200);

    expect(requestState(h, 'req-deny')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('denied');
    expect(abandonmentEvents(h)).toEqual([]);
    expect(approvalCard(h, card.id).resolvedAt).not.toBeNull();
    expect(resolutionDetail(h, card.id)).toBe('Denied by the owner; nothing was run.');
    expect(await boardCard(h, card.id)).toMatchObject({ resolvedBy: 'gru', resolutionDetail: 'Denied by the owner; nothing was run.' });
  });

  it('refuses retirement_available and names ordinary retirement on the card', async () => {
    const repo = makeFixtureRepo('oa-retirement-available');
    cleanupRepos.push(repo);
    const h = await boot();
    await seededLiveRequest(h, repo, 'job-retire', 'req-retire');
    const proposal = await propose(h, 'req-retire');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');

    expect(requestState(h, 'req-retire')).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal).toEqual({ code: 'retirement_available', blockers: [] });
    expect(resolutionDetail(h, card.id)).toBe('Not run: retirement_available\nOrdinary retirement is available; Gru retires it instead.');
    expect(await boardCard(h, card.id)).toMatchObject({
      resolutionDetail: 'Not run: retirement_available\nOrdinary retirement is available; Gru retires it instead.' });
    expect(abandonmentEvents(h)).toEqual([]);
  });
});

describe('owner approval — the Approve is bound to the fences read when Gru asked', () => {
  const stale = async (
    label: string,
    stage: (h: Harness, requestId: string, lane: WorktreeLane) => string,
    expected: (requestId: string) => string,
  ): Promise<void> => {
    const repo = makeFixtureRepo(`oa-stale-${label}`);
    cleanupRepos.push(repo);
    const h = await boot();
    const { lane } = await historicalLiveRequest(h, repo, `job-stale-${label}`, `req-stale-${label}`);
    const proposal = await propose(h, `req-stale-${label}`);
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    const blocker = stage(h, `req-stale-${label}`, lane);
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, `req-stale-${label}`)).toBe(expected(`req-stale-${label}`));
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal).toEqual({ code: 'stale-fence', blockers: [blocker] });
    expect(abandonmentEvents(h)).toEqual([]);
    // The card says what was not run and why, one blocker per line (F7).
    expect((await boardCard(h, card.id))['resolutionDetail']).toBe(`Not run: stale-fence\n${blocker}`);
  };

  it('refuses a changed state', async () => {
    await stale('state', (h, requestId) => {
      const before = h.ledger.getDirective(requestId)!;
      const sent = h.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: before.jobId, payload: { request_id: requestId, minion_id: 'minion-admitted' } });
      h.ledger.recordDirectiveAdmission({ requestId, minionId: 'minion-admitted', eventSeq: sent.seq });
      return `state: expected ${before.state}, actual admitted`;
    }, () => 'admitted');
  });

  it('refuses a changed payload hash (staged by direct SQL: no production path changes it)', async () => {
    await stale('hash', (h, requestId) => {
      const before = h.ledger.getDirective(requestId)!;
      const staged = 'a'.repeat(64);
      // Test-only stage: an accepted request's payload hash is immutable
      // through every production path, so this fence is only reachable by
      // writing the column the way a schema-level stand-in would.
      (h.ledger as unknown as { readonly db: DatabaseSync }).db
        .prepare('UPDATE pending_directives SET payload_hash = ? WHERE request_id = ?').run(staged, requestId);
      return `payload_hash: expected ${before.payloadHash}, actual ${staged}`;
    }, () => 'dispatching');
  });

  it('refuses a changed recovery-debt generation', async () => {
    await stale('debt', (h, requestId) => {
      const debt = h.ledger.openDirectiveRecoveryDebt(requestId, 'fixture: a restart interrupted the writer');
      return `debt_generation: expected null, actual ${String(debt.generation)}`;
    }, () => 'dispatching');
  });

  it('refuses abandoned-elsewhere when another route abandoned the request after the Approve was recorded', async () => {
    const repo = makeFixtureRepo('oa-abandoned-elsewhere');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['approved-written'] });
    await historicalLiveRequest(h, repo, 'job-elsewhere', 'req-elsewhere');
    const proposal = await propose(h, 'req-elsewhere');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    // The request first: the Approve is recorded but nothing has run yet.
    expect(requestState(h, 'req-elsewhere')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('approved');
    // The owner's terminal route, not this service, closes the request.
    const row = h.ledger.getDirective('req-elsewhere')!;
    const abandoned = await call(h.port, 'POST', '/api/silas/directives/req-elsewhere/abandon', {
      expected_job_id: row.jobId, expected_state: row.state, expected_payload_hash: row.payloadHash,
      reason: 'owner closed it directly', by: 'owner', confirm_intent: true,
    });
    expect(abandoned.status).toBe(200);
    h.restart().reconcile();
    expect(requestState(h, 'req-elsewhere')).toBe('abandoned');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('abandoned-elsewhere');
    // Exactly the route's one abandonment: this service ran none.
    expect(abandonmentEvents(h)).toHaveLength(1);
    expect(abandonmentEvents(h)[0]!.payload['reason']).toBe('owner closed it directly');
  });

  it('refuses live_work when a producer appears after the proposal, and reconcile never asks twice', async () => {
    const repo = makeFixtureRepo('oa-live-work');
    cleanupRepos.push(repo);
    const h = await boot();
    const { lane } = await historicalLiveRequest(h, repo, 'job-live', 'req-live');
    const proposal = await propose(h, 'req-live');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    h.ledger.recordWorktreeProcesses({ worktreeId: lane.id, processes: [{ pid: 4242, command: 'node writer.js', evidence: 'cwd' }], state: 'live' });
    await decide(h, card.id, 'approve', 'owner');

    expect(requestState(h, 'req-live')).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('live_work');
    expect(record.refusal?.blockers).toContain(`live lane process(es): ${lane.id} pid 4242`);
    expect((await boardCard(h, card.id))['resolutionDetail'])
      .toBe(['Not run: live_work', ...record.refusal!.blockers].join('\n'));
    const cards = approvalCards(h).length;
    const ids = h.ledger.listActiveOwnerApprovalIds();
    const events = h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq);
    const once = h.restart();
    once.reconcile();
    once.reconcile();
    expect(approvalCards(h).length).toBe(cards);
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual(ids);
    expect(h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq)).toEqual(events);
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('refuses every decider that is not exactly owner, with Approve and with Deny', async () => {
    const repo = makeFixtureRepo('oa-deciders');
    cleanupRepos.push(repo);
    const h = await boot();
    const deciders = [undefined, 'gru', 'Gru', 'silas', ' owner'] as const;
    for (const [index, decider] of deciders.entries()) {
      for (const option of ['approve', 'deny'] as const) {
        const requestId = `req-decider-${String(index)}-${option}`;
        await historicalLiveRequest(h, repo, `job-decider-${String(index)}-${option}`, requestId);
        const proposal = await propose(h, requestId);
        const approval = createdApproval(proposal);
        const card = approvalCard(h, field<string>(approval, 'notification_id'));
        const recorded = await decide(h, card.id, option, decider);
        const label = `${String(decider)} ${option}`;
        // The request first: nothing ran for a decider who is not the owner.
        expect(requestState(h, requestId), label).toBe('dispatching');
        expect(recorded.status, label).toBe(200);
        expect(h.ledger.getNotification(card.id)?.decidedBy, label).toBe(decider ?? 'web');
        const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
        expect(record.state, label).toBe('refused');
        expect(record.refusal?.code, label).toBe('decider-not-owner');
        expect(record.refusal?.blockers, label).toContain(`decided by ${JSON.stringify(decider ?? 'web')}, not "owner"`);
        expect((await boardCard(h, card.id))['resolutionDetail'], label)
          .toBe(`Not run: decider-not-owner\ndecided by ${JSON.stringify(decider ?? 'web')}, not "owner"`);
      }
    }
    expect(abandonmentEvents(h)).toEqual([]);
    expect(h.spawns).toEqual([]);
  });
});

describe('owner approval — crash windows finish on reconcile, never twice', () => {
  it('record written, card not posted: reconcile (a) posts it once', async () => {
    const repo = makeFixtureRepo('oa-crash-record');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['record-written'] });
    await historicalLiveRequest(h, repo, 'job-c1', 'req-c1');
    expect((await propose(h, 'req-c1')).status).toBe(400);
    const [id] = h.ledger.listActiveOwnerApprovalIds();
    const record = h.ledger.getOwnerApproval(id!)!;
    expect(record.state).toBe('proposed');
    expect(h.ledger.getNotification(record.notificationId)).toBeNull();
    const restarted = h.restart();
    restarted.start();
    restarted.reconcile();
    expect(h.ledger.getNotification(record.notificationId)).not.toBeNull();
    expect(approvalCards(h)).toHaveLength(1);
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([id]);
    // The posted card still carries the owner's Approve to the native abandonment.
    await decide(h, record.notificationId, 'approve', 'owner');
    expect(requestState(h, 'req-c1')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(id!)?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('a decision recorded while no service was subscribed: the next start (b) processes it', async () => {
    const repo = makeFixtureRepo('oa-crash-decision');
    cleanupRepos.push(repo);
    const h = await boot({ startService: false });
    await historicalLiveRequest(h, repo, 'job-c2', 'req-c2');
    const proposal = await propose(h, 'req-c2');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'approve', 'owner')).status).toBe(200);
    // No subscriber ran it: the record is still proposed and the request live.
    expect(requestState(h, 'req-c2')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('proposed');
    h.service.current.start();
    expect(requestState(h, 'req-c2')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('approved written, execution not started: reconcile (c) revalidates and executes once', async () => {
    const repo = makeFixtureRepo('oa-crash-approved');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['approved-written'] });
    await historicalLiveRequest(h, repo, 'job-c3', 'req-c3');
    const proposal = await propose(h, 'req-c3');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, 'req-c3')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('approved');
    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    expect(requestState(h, 'req-c3')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('ledger abandoned, record not settled: reconcile (d) reads its own audit as succeeded', async () => {
    const repo = makeFixtureRepo('oa-crash-ledger');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['action-recorded'] });
    await historicalLiveRequest(h, repo, 'job-c4', 'req-c4');
    const proposal = await propose(h, 'req-c4');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, 'req-c4')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    const own = abandonmentEvents(h);
    expect(own).toHaveLength(1);
    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(record.auditEventSeq).toBe(own[0]!.seq);
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('a foreign abandonment after executing was written: reconcile (d) refuses abandoned-elsewhere', async () => {
    const repo = makeFixtureRepo('oa-crash-foreign');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    await historicalLiveRequest(h, repo, 'job-c5', 'req-c5');
    const proposal = await propose(h, 'req-c5');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    const row = h.ledger.getDirective('req-c5')!;
    const abandoned = await call(h.port, 'POST', '/api/silas/directives/req-c5/abandon', {
      expected_job_id: row.jobId, expected_state: row.state, expected_payload_hash: row.payloadHash,
      reason: 'the owner closed it on the terminal route', by: 'owner', confirm_intent: true,
    });
    expect(abandoned.status).toBe(200);
    expect(requestState(h, 'req-c5')).toBe('abandoned');
    h.restart().reconcile();
    expect(requestState(h, 'req-c5')).toBe('abandoned');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('abandoned-elsewhere');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('executing written with no abandonment: reconcile (e) revalidates and executes once', async () => {
    const repo = makeFixtureRepo('oa-crash-executing');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    await historicalLiveRequest(h, repo, 'job-c6', 'req-c6');
    const proposal = await propose(h, 'req-c6');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    expect(requestState(h, 'req-c6')).toBe('dispatching');
    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    expect(requestState(h, 'req-c6')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('terminal written, card open: reconcile (f) closes the card with the succeeded text', async () => {
    const repo = makeFixtureRepo('oa-crash-terminal');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['terminal-written'] });
    await historicalLiveRequest(h, repo, 'job-c7', 'req-c7');
    const proposal = await propose(h, 'req-c7');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, 'req-c7')).toBe('abandoned');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(approvalCard(h, card.id).resolvedAt).toBeNull();
    h.restart().reconcile();
    expect(approvalCard(h, card.id).resolvedAt).not.toBeNull();
    expect(resolutionDetail(h, card.id)).toBe(`Abandoned as outcome-unknown (abandonment event seq ${String(record.auditEventSeq)}).`);
    // The reconcile closure shows the same result on the card the board renders.
    expect(await boardCard(h, card.id)).toMatchObject({ resolvedBy: 'gru',
      resolutionDetail: `Abandoned as outcome-unknown (abandonment event seq ${String(record.auditEventSeq)}).` });
  });

  it('card withdrawn, record still proposed: reconcile (g) ends it withdrawn', async () => {
    const repo = makeFixtureRepo('oa-crash-withdrawn');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['card-withdrawn'] });
    await seededLiveRequest(h, repo, 'job-c8', 'req-c8');
    const proposal = await propose(h, 'req-c8');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    retireLive(h, 'req-c8', await jobLane(h, 'job-c8'));
    // The withdraw path runs on reconcile: card withdrawn, then the crash.
    h.service.current.reconcile();
    expect(requestState(h, 'req-c8')).toBe('retired');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('proposed');
    expect(approvalCard(h, card.id).resolvedBy).toBe('producer-withdrawn');
    h.restart().reconcile();
    expect(requestState(h, 'req-c8')).toBe('retired');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('withdrawn');
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('a card the reconcile cannot post ends the record refused card-post-failed, so the request can be proposed again', async () => {
    const repo = makeFixtureRepo('oa-repost-fails');
    cleanupRepos.push(repo);
    // A request id long enough to break the idempotency key's own bound.
    const requestId = `req-${'long-'.repeat(140)}`;
    expect(requestId.length).toBeGreaterThan(600);
    const h = await boot({ crashAt: ['record-written'] });
    await historicalLiveRequest(h, repo, 'job-c9', requestId);
    // The idempotency key is bounded to 128 characters, the request id is not.
    // The crash happens after the record is durable and before its card exists.
    const keyed = { idempotency_key: 'key-long-request-id', reason: 'the original producer custody is unproven' };
    expect((await propose(h, requestId, keyed)).status).toBe(400);
    const [id] = h.ledger.listActiveOwnerApprovalIds();
    expect(h.ledger.getOwnerApproval(id!)).toMatchObject({ state: 'proposed' });
    expect(h.ledger.getNotification(h.ledger.getOwnerApproval(id!)!.notificationId)).toBeNull();

    // The restarted service has no crash seam, but its card write fails for
    // good: the reconcile repost takes the same refusal branch as a fresh
    // proposal.
    h.restart({ crashAt: [], notifications: { post: () => { throw new Error('notification store unavailable'); } } }).reconcile();

    expect(requestState(h, requestId)).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(id!)!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('card-post-failed');
    expect(record.refusal?.blockers).toHaveLength(1);
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    expect(approvalCards(h)).toEqual([]);
    // Not wedged: a new proposal is not answered owner_approval_pending.
    const again = await propose(h, requestId, { idempotency_key: 'key-long-second-try', reason: 'the original producer custody is unproven' });
    expect(again.status).toBe(201);
    expect(createdApproval(again)).toMatchObject({ state: 'refused', outcome: { refusal: { code: 'card-post-failed' } } });
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('a caller reason written in internal vocabulary no longer makes the abandonment card unpostable', async () => {
    const repo = makeFixtureRepo('oa-reason-vocabulary');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-c10', 'req-c10');
    // Minions write this kind of sentence constantly; the face stays plain and
    // the reason remains evidence in Details (#570).
    const created = await propose(h, 'req-c10', { reason: 'the lane vanished mid-run' });
    expect(created.status).toBe(201);
    const approval = createdApproval(created);
    expect(approval.state).toBe('proposed');
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect(card.decision?.context).toBe('Gru cannot tell whether this directive finished what it started. Gru’s reason is in Details.');
    expect(card.detail).toContain('Reason: the lane vanished mid-run');
  });

  it('keeps retrying a card the store could not take yet: a busy store is not a card that can never exist', async () => {
    const repo = makeFixtureRepo('oa-repost-busy');
    cleanupRepos.push(repo);
    const busy = (): Error => Object.assign(new Error('database is locked'), { errcode: 5 });
    expect(isTransientCardPostFailure(busy())).toBe(true);
    expect(isTransientCardPostFailure(Object.assign(new Error('x'), { errcode: 261 }))).toBe(true);
    expect(isTransientCardPostFailure(Object.assign(new Error('x'), { errcode: 6 }))).toBe(true);
    expect(isTransientCardPostFailure(new Error('decision.question must be at most 300 characters'))).toBe(false);
    expect(isTransientCardPostFailure(Object.assign(new Error('constraint failed'), { errcode: 19 }))).toBe(false);
    expect(isTransientCardPostFailure('database is locked')).toBe(false);

    // The proposal itself: the first post meets a busy store.
    let posts = 0;
    const h = await boot();
    const flaky: Pick<NotificationCenter, 'post'> = {
      post: (input) => { posts += 1; if (posts === 1) throw busy(); return h.notifications.post(input); },
    };
    h.restart({ notifications: flaky });
    await historicalLiveRequest(h, repo, 'job-c10', 'req-c10');
    const created = await propose(h, 'req-c10');
    expect(created.status).toBe(201);
    // Not refused: the record waits for its card, the request is still live, and Gru is not told "pending" twice.
    expect(createdApproval(created)).toMatchObject({ state: 'proposed', outcome: { refusal: null } });
    expect(requestState(h, 'req-c10')).toBe('dispatching');
    expect(approvalCards(h)).toEqual([]);
    expect((await propose(h, 'req-c10', { idempotency_key: 'another-key' })).status).toBe(409);
    // The next reconcile posts the card once, and the card still carries the owner's Approve.
    h.service.current.reconcile();
    h.service.current.reconcile();
    expect(approvalCards(h)).toHaveLength(1);
    expect(posts).toBe(2);
    h.service.current.start();
    const id = field<string>(createdApproval(created), 'id');
    await decide(h, `owner-approval:${id}`, 'approve', 'owner');
    expect(requestState(h, 'req-c10')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(id)?.state).toBe('succeeded');
  });

  it('a reconcile repost that meets a busy store leaves the record proposed and tries again', async () => {
    const repo = makeFixtureRepo('oa-repost-busy-reconcile');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['record-written'] });
    await historicalLiveRequest(h, repo, 'job-c11', 'req-c11');
    expect((await propose(h, 'req-c11')).status).toBe(400);
    const [id] = h.ledger.listActiveOwnerApprovalIds();
    let posts = 0;
    h.restart({ crashAt: [], notifications: { post: (input) => {
      posts += 1;
      if (posts < 3) throw Object.assign(new Error('database is locked'), { errcode: 5 });
      return h.notifications.post(input);
    } } });
    h.service.current.reconcile();
    h.service.current.reconcile();
    // Two busy answers later: still proposed, nothing refused, no card, one record.
    expect(requestState(h, 'req-c11')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(id!)).toMatchObject({ state: 'proposed', refusal: null });
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([id]);
    expect(approvalCards(h)).toEqual([]);
    h.service.current.reconcile();
    expect(posts).toBe(3);
    expect(approvalCards(h)).toHaveLength(1);
    expect(h.ledger.getOwnerApproval(id!)?.state).toBe('proposed');
    h.service.current.start();
    await decide(h, h.ledger.getOwnerApproval(id!)!.notificationId, 'approve', 'owner');
    expect(requestState(h, 'req-c11')).toBe('abandoned');
  });

  it('keeps a record proposed when the post threw after the card was committed: the card exists and is decidable', async () => {
    const repo = makeFixtureRepo('oa-post-threw-after-commit');
    cleanupRepos.push(repo);
    const h = await boot();
    // The real center commits the row, then something after the write (the bell hook) throws.
    h.restart({ notifications: { post: (input) => { h.notifications.post(input); throw new Error('owner bell hook failed'); } } });
    await historicalLiveRequest(h, repo, 'job-c12', 'req-c12');
    const created = await propose(h, 'req-c12');
    expect(created.status).toBe(201);
    const id = field<string>(createdApproval(created), 'id');
    // Not refused: the card exists, so the proposal stands and a second proposal is still "pending".
    expect(createdApproval(created)).toMatchObject({ state: 'proposed', outcome: { refusal: null } });
    expect(approvalCards(h)).toHaveLength(1);
    expect((await propose(h, 'req-c12', { idempotency_key: 'another-key' })).status).toBe(409);
    expect(requestState(h, 'req-c12')).toBe('dispatching');
    // ...and the owner's Approve on that card is carried out, not recorded and ignored.
    h.service.current.start();
    await decide(h, `owner-approval:${id}`, 'approve', 'owner');
    expect(requestState(h, 'req-c12')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(id)?.state).toBe('succeeded');
    expect(approvalCards(h)).toHaveLength(1);
  });

  it('succeeds once with a real card close, and a second reconcile appends nothing', async () => {
    const repo = makeFixtureRepo('oa-once');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-once', 'req-once');
    const proposal = await propose(h, 'req-once');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, 'req-once')).toBe('abandoned');
    const seqs = h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq);
    h.restart().reconcile();
    expect(h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq)).toEqual(seqs);
    expect(abandonmentEvents(h)).toHaveLength(1);
  });
});

describe('owner approval — a failing action is bounded and says so without leaking a credential', () => {
  const SENTINEL = 'AbCdEf123456';

  it('counts attempts across restarts and refuses execution-error on the third', async () => {
    const repo = makeFixtureRepo('oa-execution-error');
    cleanupRepos.push(repo);
    const h = await boot({
      abandonment: () => {
        throw new Error(`native abandonment transport failed (Authorization: Bearer ${SENTINEL}) while the ledger was busy`);
      },
    });
    await historicalLiveRequest(h, repo, 'job-e1', 'req-e1');
    const proposal = await propose(h, 'req-e1');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    // The request first: a failing native call leaves it live.
    expect(requestState(h, 'req-e1')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))).toMatchObject({ state: 'executing', attempts: 1 });
    h.restart().reconcile();
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))).toMatchObject({ state: 'executing', attempts: 2 });
    h.restart().reconcile();
    expect(requestState(h, 'req-e1')).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.attempts).toBe(3);
    expect(countEvents(h, 'owner-approval.attempt-failed')).toBe(OWNER_APPROVAL_MAX_ATTEMPTS);
    expect(record.refusal?.code).toBe('execution-error');
    const message = record.refusal?.blockers[0] ?? '';
    expect([...message].length).toBeLessThanOrEqual(300);
    expect(message).not.toContain(SENTINEL);
    expect(message).toContain('Bearer');
    expect(abandonmentEvents(h)).toEqual([]);
    expect(approvalCard(h, card.id).resolvedAt).not.toBeNull();
  });
});

describe('owner approval — the route evidence reaches the abandonment', () => {
  it('refuses live_work while a pace-gate worker turn is queued for the job, on the record and on the card', async () => {
    const repo = makeFixtureRepo('oa-queued-turn');
    cleanupRepos.push(repo);
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 1 });
    const h = await boot({ workerGate: gate });
    await historicalLiveRequest(h, repo, 'job-queued', 'req-queued');
    const approval = createdApproval(await propose(h, 'req-queued'));
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    // Fill the single slot, then queue a real producer acquisition for the job.
    const held = await gate.acquireWorkerTurn({ id: 'holder', label: 'other lane', jobId: 'other-job' });
    const queued = gate.acquireWorkerTurn({ id: 'job-queued', label: 'directive (fresh minion) → job-queued', jobId: 'job-queued' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(gate.view().worker.queued.some((entry) => entry.id === 'job-queued')).toBe(true);
    await decide(h, card.id, 'approve', 'owner');

    expect(requestState(h, 'req-queued')).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('live_work');
    expect(record.refusal?.blockers.join(' ')).toContain('queued worker turn');
    expect(abandonmentEvents(h)).toEqual([]);
    const text = (await boardCard(h, card.id))['resolutionDetail'];
    expect(text).toBe(['Not run: live_work', ...record.refusal!.blockers].join('\n'));
    expect(text).toContain('queued worker turn');
    held.release();
    (await queued).release();
  });

  it('refuses live_work for a producer the supervisor still reports, on the record and on the card', async () => {
    const repo = makeFixtureRepo('oa-producer-blocker');
    cleanupRepos.push(repo);
    let blockers: readonly string[] = [];
    const h = await boot({ pendingProducerBlockers: () => blockers });
    await historicalLiveRequest(h, repo, 'job-blocked', 'req-blocked');
    const approval = createdApproval(await propose(h, 'req-blocked'));
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    blockers = ['job admission in flight: probe producer'];
    await decide(h, card.id, 'approve', 'owner');

    expect(requestState(h, 'req-blocked')).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('live_work');
    expect(record.refusal?.blockers).toContain('job admission in flight: probe producer');
    expect(abandonmentEvents(h)).toEqual([]);
    expect((await boardCard(h, card.id))['resolutionDetail'])
      .toBe(['Not run: live_work', ...record.refusal!.blockers].join('\n'));
  });
});

describe('owner approval — the stored failure message is redacted, then cut to 300 characters', () => {
  const SENTINEL = 'zQ7vK2mX9pLw';
  const BEARER = 'Authorization: Bearer ';

  /** Drive a record through its three failing attempts and return it. */
  const failThrice = async (label: string, message: string): Promise<{ h: Harness; record: ReturnType<LedgerApi['getOwnerApproval']> & object; cardId: string }> => {
    const repo = makeFixtureRepo(`oa-cut-${label}`);
    cleanupRepos.push(repo);
    const h = await boot({ abandonment: () => { throw new Error(message); } });
    await historicalLiveRequest(h, repo, `job-cut-${label}`, `req-cut-${label}`);
    const approval = createdApproval(await propose(h, `req-cut-${label}`));
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, `req-cut-${label}`)).toBe('dispatching');
    h.restart().reconcile();
    h.restart().reconcile();
    expect(requestState(h, `req-cut-${label}`)).toBe('dispatching');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record).toMatchObject({ state: 'refused', attempts: 3 });
    return { h, record, cardId: card.id };
  };

  it('drops a credential that begins after position 300 along with the rest of the cut', async () => {
    const message = `${'x'.repeat(320)} ${BEARER}${SENTINEL}`;
    expect(message.indexOf(SENTINEL)).toBeGreaterThan(300);
    expect(redactCredentials(message)).not.toContain(SENTINEL);
    const { h, record, cardId } = await failThrice('after', message);
    const stored = record.refusal?.blockers[0] ?? '';
    expect(record.refusal?.code).toBe('execution-error');
    expect(stored).toBe(redactCredentials(message).slice(0, 300));
    expect(stored).toHaveLength(300);
    expect(stored).not.toContain(SENTINEL);
    expect((await boardCard(h, cardId))['resolutionDetail']).toBe(`Not run: execution-error\n${stored}`);
  });

  it('leaves no fragment of a credential that straddles position 300', async () => {
    const head = 'y'.repeat(300 - 6 - 1 - BEARER.length);
    const message = `${head} ${BEARER}${SENTINEL} and some trailing detail`;
    expect(message.indexOf(SENTINEL)).toBeLessThan(300);
    expect(message.indexOf(SENTINEL) + SENTINEL.length).toBeGreaterThan(300);
    // The fixture really carries a credential the redactor recognises.
    expect(redactCredentials(message)).not.toContain(SENTINEL);
    const { h, record, cardId } = await failThrice('straddle', message);
    const stored = record.refusal?.blockers[0] ?? '';
    // Redaction first, then the cut: cutting first would keep six characters of the credential.
    expect(stored).toBe(redactCredentials(message).slice(0, 300));
    expect(stored).toHaveLength(300);
    expect(stored).not.toContain(SENTINEL.slice(0, 6));
    expect(stored).not.toContain(SENTINEL.slice(-6));
    expect((await boardCard(h, cardId))['resolutionDetail'] as string).not.toContain(SENTINEL.slice(0, 6));
    for (const event of eventsOfKind(h, 'owner-approval.attempt-failed')) expect(JSON.stringify(event.payload)).not.toContain(SENTINEL.slice(0, 6));
  });
});

describe('owner approval — proposal answers and readback', () => {
  it('answers 201, 200 for a same-body replay, 409 for a changed body, 409 while pending, 409 not live and 404 unknown', async () => {
    const repo = makeFixtureRepo('oa-answers');
    cleanupRepos.push(repo);
    const h = await boot();
    await seededLiveRequest(h, repo, 'job-a1', 'req-a1');
    const created = await propose(h, 'req-a1');
    expect(created.status).toBe(201);
    expect(createdApproval(created)).toMatchObject({ kind: 'directive-abandon', request_id: 'req-a1', job_id: 'job-a1',
      state: 'proposed', attempts: 0, reason: REASON });
    // Same key and same body: the same proposal.
    const replayed = await propose(h, 'req-a1');
    expect(replayed.status).toBe(200);
    expect(field<string>(createdApproval(replayed), 'id')).toBe(field<string>(createdApproval(created), 'id'));
    expect(approvalCards(h)).toHaveLength(1);
    // Same key, different body.
    const conflict = await propose(h, 'req-a1', { reason: 'a different reason' });
    expect(conflict.status).toBe(409);
    expect(field<string>(conflict.json, 'error')).toBe('owner_approval_key_conflict');
    // Another key while the request's record is still open.
    const pending = await propose(h, 'req-a1', { idempotency_key: 'another-key' });
    expect(pending.status).toBe(409);
    expect(field<string>(pending.json, 'error')).toBe('owner_approval_pending');
    expect(field<string>(pending.json, 'approval_id')).toBe(field<string>(createdApproval(created), 'id'));
    // An unknown request.
    const unknown = await propose(h, 'req-missing');
    expect(unknown.status).toBe(404);
    expect(field<string>(unknown.json, 'error')).toBe('owner_approval_unknown_request');
    // A request that is no longer live.
    retireLive(h, 'req-a1', await jobLane(h, 'job-a1'));
    const notLive = await propose(h, 'req-a1', { idempotency_key: 'third-key' });
    expect(notLive.status).toBe(409);
    expect(field<string>(notLive.json, 'error')).toBe('owner_approval_not_live');
  });

  it('answers a replay of the original key and body with 200 after the request has ended, before any not-live check', async () => {
    const repo = makeFixtureRepo('oa-replay-after-end');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-rp1', 'req-rp1');
    const { lane } = await seededLiveRequest(h, repo, 'job-rp2', 'req-rp2');
    const first = createdApproval(await propose(h, 'req-rp1'));
    const second = createdApproval(await propose(h, 'req-rp2'));
    // One request ends by the owner's Approve (abandoned), the other is retired.
    await decide(h, field<string>(first, 'notification_id'), 'approve', 'owner');
    expect(requestState(h, 'req-rp1')).toBe('abandoned');
    retireLive(h, 'req-rp2', lane);
    h.service.current.reconcile();
    expect(requestState(h, 'req-rp2')).toBe('retired');
    expect(h.ledger.getOwnerApproval(field<string>(second, 'id'))?.state).toBe('withdrawn');
    const events = h.ledger.listEvents({ limit: 1_000 }).length;

    const replayedAbandoned = await propose(h, 'req-rp1');
    expect(replayedAbandoned.status).toBe(200);
    expect(createdApproval(replayedAbandoned)).toMatchObject({ id: field<string>(first, 'id'), state: 'succeeded' });
    const replayedRetired = await propose(h, 'req-rp2');
    expect(replayedRetired.status).toBe(200);
    expect(createdApproval(replayedRetired)).toMatchObject({ id: field<string>(second, 'id'), state: 'withdrawn' });
    // A replay writes nothing: no record, card or event.
    expect(h.ledger.listEvents({ limit: 1_000 })).toHaveLength(events);
    // A different key for the ended request is the not-live answer.
    const fresh = await propose(h, 'req-rp1', { idempotency_key: 'a-new-key' });
    expect(fresh.status).toBe(409);
    expect(field<string>(fresh.json, 'error')).toBe('owner_approval_not_live');
  });

  it('accepts a 128-character idempotency key and refuses a 129-character one', async () => {
    const repo = makeFixtureRepo('oa-key-bound');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-kb', 'req-kb');
    const tooLong = await propose(h, 'req-kb', { idempotency_key: 'k'.repeat(129) });
    expect(tooLong.status).toBe(400);
    expect(field<string>(tooLong.json, 'error')).toBe('bad_request');
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    const longest = await propose(h, 'req-kb', { idempotency_key: 'k'.repeat(128) });
    expect(longest.status).toBe(201);
    expect(h.ledger.getOwnerApproval(field<string>(createdApproval(longest), 'id'))?.idempotencyKey).toBe('k'.repeat(128));
  });

  it('rejects malformed input and any producer other than gru', async () => {
    const repo = makeFixtureRepo('oa-input');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-i1', 'req-i1');
    const cases: readonly [string, Record<string, unknown>][] = [
      ['blank reason', { reason: '   ' }],
      ['carriage return', { reason: 'line one\rline two' }],
      ['DEL', { reason: `bad${String.fromCodePoint(0x7f)}byte` }],
      ['C1 control (NEL)', { reason: `bad${String.fromCodePoint(0x85)}byte` }],
      ['C1 control (last)', { reason: `bad${String.fromCodePoint(0x9f)}byte` }],
      ['line separator', { reason: `bad${String.fromCodePoint(0x2028)}line` }],
      ['paragraph separator', { reason: `bad${String.fromCodePoint(0x2029)}paragraph` }],
      ['bidi embedding', { reason: `bad${String.fromCodePoint(0x202a)}embed` }],
      ['bidi override', { reason: `bad${String.fromCodePoint(0x202e)}override` }],
      ['bidi isolate', { reason: `bad${String.fromCodePoint(0x2066)}isolate` }],
      ['bidi isolate end', { reason: `bad${String.fromCodePoint(0x2069)}pop` }],
      ['too long', { reason: 'x'.repeat(OWNER_APPROVAL_REASON_MAX_CHARS + 1) }],
      ['bad key', { idempotency_key: 'has spaces' }],
      ['empty key', { idempotency_key: '' }],
      ['owner attribution', { by: 'owner' }],
      ['format character in reason', { reason: 'custody\u200bunknown' }],
      ['missing by', { by: undefined }],
      ['unknown kind', { kind: 'rebrief-abandon' }],
    ];
    for (const [label, overrides] of cases) {
      const refused = await propose(h, 'req-i1', overrides);
      expect(refused.status, label).toBe(400);
      expect(field<string>(refused.json, 'error'), label).toBe('bad_request');
    }
    expect(approvalCards(h)).toEqual([]);
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    // Tab and LF are allowed reason characters, and so is ordinary non-ASCII text.
    const allowed = await propose(h, 'req-i1', { reason: 'custody\tunknown\nrestart: caf\u00e9 \u2014 ok' });
    expect(allowed.status).toBe(201);
  });

  it('refuses a card post that throws and ends the record card-post-failed', async () => {
    const repo = makeFixtureRepo('oa-card-post');
    cleanupRepos.push(repo);
    const h = await boot({ notifications: { post: () => { throw new Error('notification store unavailable'); } } });
    await historicalLiveRequest(h, repo, 'job-p1', 'req-p1');
    const created = await propose(h, 'req-p1');
    expect(created.status).toBe(201);
    expect(createdApproval(created)).toMatchObject({ state: 'refused', outcome: { refusal: { code: 'card-post-failed' } } });
    expect(requestState(h, 'req-p1')).toBe('dispatching');
    expect(approvalCards(h)).toEqual([]);
  });

  it('authenticates every route and answers 503 when the service is not hosted', async () => {
    const repo = makeFixtureRepo('oa-auth');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-auth', 'req-auth');
    expect((await call(h.port, 'POST', '/api/owner-approvals', proposalBody('req-auth'), null)).status).toBe(401);
    expect((await call(h.port, 'GET', '/api/owner-approvals/oa-missing', undefined, null)).status).toBe(401);
    expect((await call(h.port, 'POST', '/api/owner-approvals', proposalBody('req-auth'), 'wrong-token')).status).toBe(401);
    const missing = await call(h.port, 'GET', '/api/owner-approvals/oa-missing');
    expect(missing.status).toBe(404);
    expect(field<string>(missing.json, 'error')).toBe('owner_approval_not_found');
    const other = await boot({ host: false });
    const unhosted = await call(other.port, 'POST', '/api/owner-approvals', proposalBody('req-auth'));
    expect(unhosted.status).toBe(503);
    expect(field<string>(unhosted.json, 'error')).toBe('owner_approvals_not_hosted');
    expect((await call(other.port, 'GET', '/api/owner-approvals/oa-x')).status).toBe(503);
  });

  it('POST’s approval is exactly the GET body, with the four fences and ordered history', async () => {
    const repo = makeFixtureRepo('oa-readback');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-r1', 'req-r1');
    const created = await propose(h, 'req-r1');
    const approval = createdApproval(created);
    const id = field<string>(approval, 'id');
    const read = await call(h.port, 'GET', `/api/owner-approvals/${id}`);
    expect(read.status).toBe(200);
    expect(read.json).toEqual(approval);
    expect(read.json).toMatchObject({
      id,
      kind: 'directive-abandon',
      request_id: 'req-r1',
      job_id: 'job-r1',
      state: 'proposed',
      attempts: 0,
      notification_id: `owner-approval:${id}`,
      fences: { job_id: 'job-r1', state: 'dispatching', payload_hash: h.ledger.getDirective('req-r1')?.payloadHash, debt_generation: null },
      outcome: { audit_event_seq: null, refusal: null },
    });
    expect(field<unknown[]>(read.json, 'history')).toEqual([{ state: 'proposed', at: expect.any(String), detail: 'proposed by gru' }]);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    const settled = await call(h.port, 'GET', `/api/owner-approvals/${id}`);
    expect(field<{ readonly state: string }[]>(settled.json, 'history').map((entry) => entry.state))
      .toEqual(['proposed', 'approved', 'executing', 'succeeded']);
    expect(field<Record<string, unknown>>(settled.json, 'outcome')).toMatchObject({
      audit_event_seq: abandonmentEvents(h)[0]!.seq, refusal: null });
  });
});

describe('owner approval — the result stays on the board after the card resolves', () => {
  it('keeps a just-resolved approval card in the snapshot however many notifications arrived since it was posted', async () => {
    const repo = makeFixtureRepo('oa-busy-board');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-busy', 'req-busy');
    await historicalLiveRequest(h, repo, 'job-old', 'req-old');
    const busy = createdApproval(await propose(h, 'req-busy'));
    const old = createdApproval(await propose(h, 'req-old'));
    // The owner answers hours later: far more than a snapshot's newest 30 notifications were posted since.
    for (let index = 0; index < 45; index += 1) {
      h.notifications.post({ kind: 'test.feed', routing: 'fyi', severity: 'info', title: `feed row ${String(index)}`, detail: null });
    }
    await decide(h, field<string>(busy, 'notification_id'), 'approve', 'owner');
    await decide(h, field<string>(old, 'notification_id'), 'deny', 'owner');

    expect(requestState(h, 'req-busy')).toBe('abandoned');
    expect(requestState(h, 'req-old')).toBe('dispatching');
    const seq = abandonmentEvents(h)[0]!.seq;
    expect(await boardCard(h, field<string>(busy, 'notification_id'))).toMatchObject({
      resolvedBy: 'gru', resolutionDetail: `Abandoned as outcome-unknown (abandonment event seq ${String(seq)}).` });
    expect(await boardCard(h, field<string>(old, 'notification_id'))).toMatchObject({
      resolvedBy: 'gru', resolutionDetail: 'Denied by the owner; nothing was run.' });
    // The window is bounded: a card resolved long ago is not carried in every snapshot.
    (h.db.handle).prepare('UPDATE notifications SET resolved_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', field<string>(old, 'notification_id'));
    expect(await boardCardOrNull(h, field<string>(old, 'notification_id'))).toBeNull();
    expect(await boardCard(h, field<string>(busy, 'notification_id'))).toMatchObject({ resolvedBy: 'gru' });
  });
});

describe('owner approval — the readback does not scan the event log', () => {
  it('reads a record\u2019s history through the kind index, not a scan of every event', async () => {
    const h = await boot({ startService: false });
    const plan = h.db.handle.prepare(`EXPLAIN QUERY PLAN ${OWNER_APPROVAL_HISTORY_SQL}`).all('oa-any') as { readonly detail: string }[];
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('SEARCH events USING INDEX idx_events_kind');
    expect(details).not.toMatch(/SCAN events/u);
  });
});

describe('owner approval — the card the owner answers', () => {
  it('carries every required field, the full reason and the four fences', async () => {
    const repo = makeFixtureRepo('oa-card-fields');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-f1', 'req-f1');
    const reason = `custody unknown: ${'detail '.repeat(70)}`.slice(0, OWNER_APPROVAL_REASON_MAX_CHARS);
    expect(reason.length).toBe(OWNER_APPROVAL_REASON_MAX_CHARS);
    const created = await propose(h, 'req-f1', { reason });
    const approval = createdApproval(created);
    const id = field<string>(approval, 'id');
    const row = h.ledger.getDirective('req-f1')!;
    const card = approvalCard(h, `owner-approval:${id}`);
    expect(card).toMatchObject({
      kind: DIRECTIVE_ABANDON_CARD_KIND,
      routing: 'needs-owner',
      severity: 'error',
      title: 'A directive may never have finished — give up on it?',
      agentId: null,
      decidedAt: null,
      resolvedAt: null,
    });
    expect(card.decision).toMatchObject({
      question: 'Give up on this directive?',
      recommendation: expect.stringMatching(/^No recommendation — either choice is fine/u),
      ifNothing: 'If you do nothing, the request stays exactly as it is: nothing is closed and nothing is re-run. The sender withdraws it if it no longer needs an answer.',
      reservedClass: 'destructive',
      whyNotDelegable: 'Only the owner may close a request when the app cannot prove what became of it.',
      discussion: false,
    });
    // The ids, the state, the bound facts and Gru's reason are evidence (#570):
    // the caller's prose must never be able to make the card unpostable.
    expect(card.decision?.context).toBe('Gru cannot tell whether this directive finished what it started. Gru’s reason is in Details.');
    expect(card.decision?.options.map((option) => option.id)).toEqual(['approve', 'deny']);
    // An approval card states no preference, so it marks no option.
    expect(card.decision?.recommendedOption).toBeUndefined();
    expect(card.decision?.options[0]).toEqual({ id: 'approve', label: 'Approve',
      consequence: 'Closes the request as never-proved. Nothing is re-run and no completion is recorded. ' +
        "The job keeps its status, and its workspace stays held until the job is closed or new approved work is admitted there." });
    expect(card.decision?.options[1]).toEqual({ id: 'deny', label: 'Deny', consequence: 'Nothing runs. The request stays as it is.' });
    for (const option of card.decision!.options) expect([...option.consequence].length).toBeLessThanOrEqual(400);
    expect(card.detail).toContain(`Reason: ${reason}`);
    for (const fence of [`job_id: ${row.jobId}`, `state: ${row.state}`, `payload_hash: ${row.payloadHash}`, 'debt_generation: none']) {
      expect(card.detail, fence).toContain(fence);
    }
  });
});

describe('owner approval — reconcile, withdrawal and shutdown', () => {
  it('an ended record\'s card that records only the chosen option is closed through follow-through, never withdrawn', async () => {
    const repo = makeFixtureRepo('oa-partial-ended');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-p1', 'req-p1');
    const approval = createdApproval(await propose(h, 'req-p1'));
    const cardId = field<string>(approval, 'notification_id');
    h.db.handle.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(cardId);
    h.ledger.endOwnerApproval(field<string>(approval, 'id'), { state: 'withdrawn', detail: 'fixture: no choice is needed' });

    h.service.current.reconcile();

    expect(approvalCard(h, cardId)).toMatchObject({ resolvedBy: 'gru', decidedOption: 'approve', resolutionDetail: 'The proposal ended without being carried out.' });
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('a proposed record whose card was closed with only the chosen option on it still ends, so it cannot hold its subject for good', async () => {
    const repo = makeFixtureRepo('oa-partial-closed');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-p2', 'req-p2');
    const approval = createdApproval(await propose(h, 'req-p2'));
    const id = field<string>(approval, 'id');
    const cardId = field<string>(approval, 'notification_id');
    h.db.handle.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(cardId);
    h.ledger.resolveOwnerDecision(cardId, 'fixture: closed through follow-through', { credential: 'internal', declaredActor: null });

    h.service.current.reconcile();

    expect(h.ledger.getOwnerApproval(id)?.state).toBe('withdrawn');
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('runs reconcile on the interval and stop() clears it', async () => {
    const repo = makeFixtureRepo('oa-interval');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['record-written'] });
    await historicalLiveRequest(h, repo, 'job-t1', 'req-t1');
    expect(h.interval.period).toBe(OWNER_APPROVAL_RECONCILE_INTERVAL_MS);
    expect(h.interval.started).toBe(1);
    expect((await propose(h, 'req-t1')).status).toBe(400);
    const [id] = h.ledger.listActiveOwnerApprovalIds();
    const record = h.ledger.getOwnerApproval(id!)!;
    expect(h.ledger.getNotification(record.notificationId)).toBeNull();
    // One reconcile (what an interval tick runs) posts the card the crash lost.
    h.service.current.reconcile();
    expect(h.ledger.getNotification(record.notificationId)).not.toBeNull();
    // One injected interval tick is one reconcile: it closes an open card of
    // an ended record.
    h.ledger.endOwnerApproval(id!, { state: 'withdrawn', detail: 'fixture: no choice is needed' });
    expect(approvalCard(h, record.notificationId).resolvedAt).toBeNull();
    h.interval.fn!();
    expect(approvalCard(h, record.notificationId).resolvedBy).toBe('producer-withdrawn');
    h.service.current.stop();
    expect(h.interval.cleared).toBe(1);
    h.service.current.stop();
    expect(h.interval.cleared).toBe(1);
  });

  it('withdraws a proposed card once its request is retired, leaving no non-terminal record', async () => {
    const repo = makeFixtureRepo('oa-withdraw');
    cleanupRepos.push(repo);
    const h = await boot();
    const { lane } = await seededLiveRequest(h, repo, 'job-w1', 'req-w1');
    const proposal = await propose(h, 'req-w1');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    retireLive(h, 'req-w1', lane);
    h.service.current.reconcile();
    expect(requestState(h, 'req-w1')).toBe('retired');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('withdrawn');
    expect(h.ledger.listActiveOwnerApprovalIds()).toEqual([]);
    expect(approvalCard(h, card.id).resolvedBy).toBe('producer-withdrawn');
    expect(await boardCard(h, card.id)).toMatchObject({ resolvedBy: 'producer-withdrawn',
      resolutionDetail: 'Request req-w1 is no longer live; nothing from this card is run.' });
    expect(abandonmentEvents(h)).toEqual([]);
  });

  it('withdraws each open undecided card when the service is not hosted, and leaves decided and executing records for a hosting boot', async () => {
    const repo = makeFixtureRepo('oa-unhosted');
    cleanupRepos.push(repo);
    const h = await boot({ startService: false });
    await historicalLiveRequest(h, repo, 'job-u-open', 'req-u-open');
    await historicalLiveRequest(h, repo, 'job-u-decided', 'req-u-decided');
    const open = createdApproval(await propose(h, 'req-u-open'));
    const decided = createdApproval(await propose(h, 'req-u-decided'));
    const openCard = approvalCard(h, field<string>(open, 'notification_id'));
    const decidedCard = approvalCard(h, field<string>(decided, 'notification_id'));
    // The owner approved while the service was not listening; nothing ran it.
    expect((await decide(h, decidedCard.id, 'approve', 'owner')).status).toBe(200);
    expect(h.ledger.getOwnerApproval(field<string>(decided, 'id'))?.state).toBe('proposed');

    // The next boot does not host the service (Silas ops off).
    const outcome = withdrawUnhostedOwnerApprovals({ ledger: h.ledger });

    expect(requestState(h, 'req-u-open')).toBe('dispatching');
    expect(requestState(h, 'req-u-decided')).toBe('dispatching');
    expect(outcome).toEqual({ withdrawn: [field<string>(open, 'id')], kept: [field<string>(decided, 'id')] });
    // The undecided card is withdrawn and its record ended with the named reason.
    expect(h.ledger.getOwnerApproval(field<string>(open, 'id'))?.state).toBe('withdrawn');
    expect(h.ledger.ownerApprovalHistory(field<string>(open, 'id')).at(-1)).toMatchObject({ state: 'withdrawn' });
    expect(h.ledger.ownerApprovalHistory(field<string>(open, 'id')).at(-1)?.detail?.startsWith(OWNER_APPROVAL_UNHOSTED_REASON)).toBe(true);
    expect(OWNER_APPROVAL_UNHOSTED_REASON).toBe('service-unhosted');
    expect(h.ledger.getNotification(openCard.id)).toMatchObject({ resolvedBy: 'producer-withdrawn', decidedAt: null });
    expect((await boardCard(h, openCard.id))['resolutionDetail']).toContain('service-unhosted');
    // The closed card takes no decision that nothing would carry out.
    expect((await decide(h, openCard.id, 'approve', 'owner')).status).toBeGreaterThanOrEqual(400);
    expect(h.ledger.getNotification(openCard.id)?.decidedAt).toBeNull();
    // The decided record is untouched: its card stays decided and open.
    expect(h.ledger.getOwnerApproval(field<string>(decided, 'id'))?.state).toBe('proposed');
    expect(h.ledger.getNotification(decidedCard.id)).toMatchObject({ decidedOption: 'approve', resolvedAt: null });
    expect(abandonmentEvents(h)).toEqual([]);
    // Idempotent: a second unhosted boot ends nothing more.
    expect(withdrawUnhostedOwnerApprovals({ ledger: h.ledger })).toEqual({ withdrawn: [], kept: [field<string>(decided, 'id')] });

    // The next boot that hosts the service processes the decision, as today.
    h.service.current.start();
    expect(requestState(h, 'req-u-decided')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(decided, 'id'))?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('leaves an approval that was already being carried out for the boot that hosts the service again', async () => {
    const repo = makeFixtureRepo('oa-unhosted-inflight');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    await historicalLiveRequest(h, repo, 'job-u-fly', 'req-u-fly');
    const approval = createdApproval(await propose(h, 'req-u-fly'));
    await decide(h, field<string>(approval, 'notification_id'), 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');

    // It may already have run: it is neither withdrawn nor refused.
    expect(withdrawUnhostedOwnerApprovals({ ledger: h.ledger })).toEqual({ withdrawn: [], kept: [field<string>(approval, 'id')] });
    expect(requestState(h, 'req-u-fly')).toBe('dispatching');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    // Hosted again, reconcile finishes it exactly once.
    h.restart().reconcile();
    expect(requestState(h, 'req-u-fly')).toBe('abandoned');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    expect(abandonmentEvents(h)).toHaveLength(1);
  });

  it('a withdrawal that finds a recorded decision processes it instead', async () => {
    const repo = makeFixtureRepo('oa-withdraw-decided');
    cleanupRepos.push(repo);
    const h = await boot({ startService: false });
    await historicalLiveRequest(h, repo, 'job-w2', 'req-w2');
    const proposal = await propose(h, 'req-w2');
    const approval = createdApproval(proposal);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'approve', 'owner')).status).toBe(200);
    const row = h.ledger.getDirective('req-w2')!;
    expect((await call(h.port, 'POST', '/api/silas/directives/req-w2/abandon', {
      expected_job_id: row.jobId, expected_state: row.state, expected_payload_hash: row.payloadHash,
      reason: 'the owner closed it on the terminal route', by: 'owner', confirm_intent: true,
    })).status).toBe(200);
    h.service.current.start();
    expect(requestState(h, 'req-w2')).toBe('abandoned');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    // The decision was carried out (and refused as stale), never withdrawn.
    expect(record.state).toBe('refused');
    expect(record.refusal?.code).toBe('abandoned-elsewhere');
    expect(approvalCard(h, card.id).resolvedBy).toBe('gru');
  });
});

describe('owner approval — registration and wiring', () => {
  it('registers every action kind as owner-required, decision-required, producer-followed and producer-withdrawable', () => {
    expect(DIRECTIVE_ABANDON_CARD_KIND).toBe('owner-approval.directive-abandon');
    // One kind per owner-reserved action, and each is registered in all four
    // registries: a kind missing from any of them either never reaches FOR YOU
    // or turns the owner's Approve into a second actor's wake.
    expect(OWNER_APPROVAL_KINDS).toEqual(['directive-abandon', 'rebrief-abandon', 'recovery-owner-resolution', 'recovery-owner-stop']);
    for (const kind of OWNER_APPROVAL_KINDS) {
      const cardKind = OWNER_APPROVAL_CARD_KIND[kind];
      expect(cardKind, kind).toBe(`owner-approval.${kind}`);
      expect(ownerAttentionFor(cardKind), kind).toBe('owner-required');
      expect(requiresTypedDecision(cardKind), kind).toBe(true);
      expect(producerFollowsDecisionThrough(cardKind), kind).toBe(true);
      expect(producerWithdrawable(cardKind), kind).toBe(true);
    }
    // A lookalike kind is not registered by any of them.
    expect(requiresTypedDecision('owner-approval.directive-abandon.other')).toBe(false);
    expect(producerWithdrawable('owner-approval.directive-abandon.other')).toBe(false);
    expect(producerFollowsDecisionThrough('owner-approval.directive-abandon.other')).toBe(false);
    expect(ownerAttentionFor('owner-approval.directive-abandon.other')).toBe('owner-forbidden');
    expect(OWNER_APPROVAL_STATES).toEqual(['proposed', 'approved', 'executing', 'succeeded', 'denied', 'refused', 'withdrawn']);
  });

  it('serves the routes through the service itself, end to end', async () => {
    const repo = makeFixtureRepo('oa-direct-service');
    cleanupRepos.push(repo);
    const h = await boot({ startService: false });
    await historicalLiveRequest(h, repo, 'job-s1', 'req-s1');
    // A bare server that mounts only the service: no dispatch server in front.
    const http: HttpServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      void h.service.current.handle(req, res, path).then((handled) => {
        if (!handled && !res.headersSent) { res.writeHead(404); res.end(); }
      });
    });
    await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
    const port = (http.address() as AddressInfo).port;
    try {
      const created = await call(port, 'POST', '/api/owner-approvals', { ...proposalBody('req-s1'), idempotency_key: 'direct-key' });
      expect(created.status).toBe(201);
      const approval = createdApproval(created);
      const read = await call(port, 'GET', `/api/owner-approvals/${field<string>(approval, 'id')}`);
      expect(read.status).toBe(200);
      expect(read.json).toEqual(approval);
      h.service.current.start();
      await decide(h, field<string>(approval, 'notification_id'), 'approve', 'owner');
      expect(requestState(h, 'req-s1')).toBe('abandoned');
      expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    } finally {
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    }
  });

  it('main.ts constructs, starts and hosts the service and hands it to shutdown', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf-8');
    expect(source).toContain('const ownerApprovals: OwnerApprovalService | undefined =');
    expect(source).toContain('createOwnerApprovalService(');
    expect(source).toContain('ownerApprovals.start()');
    expect(source).toContain('state.ownerApprovals = ownerApprovals');
    // Passed to the dispatch server as its owner-approval surface.
    expect(source).toContain('...(ownerApprovals !== undefined ? { ownerApprovals } : {})');
    // Hosted only where the abandon route's worktrees are: Silas ops.
    expect(source).toContain('config.silas.enabled && silasSlot !== null');
    // Not hosted: what is open is withdrawn at boot, before any route can take a decision (F3).
    expect(source).toContain('if (ownerApprovals === undefined) withdrawUnhostedOwnerApprovals({');
    // The stop() ordering and its failure isolation are exercised in test/service-shutdown.test.ts.
  });
});

describe('owner approval — the abandonment audit stays attributable', () => {
  it('records the approval id in the native abandonment reason and the owner as its author', async () => {
    const repo = makeFixtureRepo('oa-audit');
    cleanupRepos.push(repo);
    const h = await boot();
    await historicalLiveRequest(h, repo, 'job-u1', 'req-u1');
    const created = await propose(h, 'req-u1');
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(requestState(h, 'req-u1')).toBe('abandoned');
    const [abandonment] = abandonmentEvents(h);
    expect(abandonment!.payload).toMatchObject({ by: 'owner', request_id: 'req-u1',
      reason: `${ownerApprovalReasonPrefix(field<string>(approval, 'id'))}${REASON}` });
    const cardEvent = eventsOfKind(h, 'notification.decision').find((event) => event.payload['id'] === card.id);
    expect(cardEvent?.payload['by']).toBe('owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
  });
});

describe('owner approval — re-brief marker abandonment', () => {
  it('abandons the marker generation once and closes the card with what happened', async () => {
    const repo = makeFixtureRepo('oa-rebrief-approve');
    cleanupRepos.push(repo);
    const h = await boot();
    const { markerId, payloadHash } = await pendingRebriefFixture(h, repo, 'job-rb1');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const id = field<string>(approval, 'id');
    expect(approval).toMatchObject({ kind: 'rebrief-abandon', request_id: null,
      subject: { kind: 'rebrief-marker', id: markerId, recovery_kind: null },
      fences: { state: null, payload_hash: payloadHash, debt_generation: null } });
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect(card.kind).toBe(OWNER_APPROVAL_CARD_KIND['rebrief-abandon']);
    expect(card.decision?.ifNothing).toContain('sender withdraws it');
    await decide(h, card.id, 'approve', 'owner');

    // The marker generation first: the owner's Approve closed exactly it.
    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(false);
    const abandonment = h.ledger.rebriefAbandonment(markerId);
    expect(abandonment).not.toBeNull();
    expect(abandonment?.abandonedBy).toBe('owner');
    expect(abandonment?.abandonReason).toBe(`${ownerApprovalReasonPrefix(id)}${REBRIEF_REASON}`);
    const events = rebriefAbandonmentEvents(h);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ by: 'owner', marker_id: markerId,
      reason: `${ownerApprovalReasonPrefix(id)}${REBRIEF_REASON}` });
    const record = h.ledger.getOwnerApproval(id)!;
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(0);
    expect(record.auditEventSeq).toBe(events[0]!.seq);
    // One card, closed with the re-brief result, and nothing else ran.
    expect(approvalCards(h)).toHaveLength(1);
    expect(resolutionDetail(h, card.id)).toBe(`Re-brief marker abandoned as outcome-unknown (abandonment event seq ${String(events[0]!.seq)}).`);
    expect(record.subject.kind).toBe('rebrief-marker');
    expect(h.spawns).toEqual([]);
    for (const kind of ['silas.directive-sent', 'job.delivered', 'silas.directive-abandoned']) {
      expect(countEvents(h, kind), kind).toBe(0);
    }
  });

  it('a Deny leaves the marker generation pending and runs nothing', async () => {
    const repo = makeFixtureRepo('oa-rebrief-deny');
    cleanupRepos.push(repo);
    const h = await boot();
    const { markerId } = await pendingRebriefFixture(h, repo, 'job-rb2');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'deny', 'owner')).status).toBe(200);

    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(true);
    expect(h.ledger.rebriefAbandonment(markerId)).toBeNull();
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('denied');
    expect(rebriefAbandonmentEvents(h)).toEqual([]);
    expect(resolutionDetail(h, card.id)).toBe('Denied by the owner; nothing was run.');
  });

  it('refuses a changed recovery-debt generation as stale-fence, with no attempt spent', async () => {
    const repo = makeFixtureRepo('oa-rebrief-stale');
    cleanupRepos.push(repo);
    const h = await boot();
    const { markerId } = await pendingRebriefFixture(h, repo, 'job-rb3');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    const debt = h.ledger.openRebriefRecoveryDebt(markerId, 'fixture: a restart interrupted the re-brief producer');
    await decide(h, card.id, 'approve', 'owner');

    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(true);
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.attempts).toBe(0);
    expect(record.refusal).toEqual({ code: 'stale-fence', blockers: [`debt_generation: expected null, actual ${String(debt.generation)}`] });
    expect(rebriefAbandonmentEvents(h)).toEqual([]);
    expect((await boardCard(h, card.id))['resolutionDetail'])
      .toBe(`Not run: stale-fence\ndebt_generation: expected null, actual ${String(debt.generation)}`);
  });

  it('refuses a decider that is not exactly owner, and the marker keeps its own abandon route', async () => {
    const repo = makeFixtureRepo('oa-rebrief-decider');
    cleanupRepos.push(repo);
    const h = await boot();
    const { markerId, payloadHash } = await pendingRebriefFixture(h, repo, 'job-rb4');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'approve', 'web')).status).toBe(200);
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal).toEqual({ code: 'decider-not-owner', blockers: ['decided by "web", not "owner"'] });
    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(true);
    expect(rebriefAbandonmentEvents(h)).toEqual([]);

    // The old owner route still carries the same abandonment, unchanged.
    const direct = await call(h.port, 'POST', `/api/silas/rebriefs/${markerId}/abandon`, {
      expected_job_id: 'job-rb4', expected_payload_hash: payloadHash,
      reason: 'the owner closed it on the terminal route', by: 'owner', confirm_intent: true,
    });
    expect(direct.status, JSON.stringify(direct.json)).toBe(200);
    expect(h.ledger.rebriefAbandonment(markerId)?.abandonReason).toBe('the owner closed it on the terminal route');
    expect(rebriefAbandonmentEvents(h)).toHaveLength(1);
    // The old route refuses anything but the owner's explicit decision.
    const other = await pendingRebriefFixture(h, repo, 'job-rb4b');
    expect((await call(h.port, 'POST', `/api/silas/rebriefs/${other.markerId}/abandon`, {
      expected_job_id: 'job-rb4b', expected_payload_hash: other.payloadHash,
      reason: 'not the owner', by: 'gru', confirm_intent: true,
    })).status).toBe(400);
  });

  it('answers a same-key replay with 200 after the marker is gone, and a reconcile appends nothing', async () => {
    const repo = makeFixtureRepo('oa-rebrief-replay');
    cleanupRepos.push(repo);
    const h = await boot();
    const { markerId } = await pendingRebriefFixture(h, repo, 'job-rb5');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    const seqs = h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq);

    const replayed = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(replayed.status).toBe(200);
    expect(createdApproval(replayed)).toMatchObject({ id: field<string>(approval, 'id'), state: 'succeeded' });
    // A different key names a marker that is gone: an unknown target, not a second abandonment.
    const fresh = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId, { idempotency_key: 'a-new-key' }));
    expect(fresh.status).toBe(404);
    expect(field<string>(fresh.json, 'error')).toBe('owner_approval_unknown_marker');

    const once = h.restart();
    once.reconcile();
    once.reconcile();
    expect(h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq)).toEqual(seqs);
    expect(approvalCards(h)).toHaveLength(1);
    expect(rebriefAbandonmentEvents(h)).toHaveLength(1);
  });

  it('a crash after the abandonment was recorded settles from its own audit, never as a stale fence', async () => {
    const repo = makeFixtureRepo('oa-rebrief-audit');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['action-recorded'] });
    const { markerId } = await pendingRebriefFixture(h, repo, 'job-rb7');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    // The marker is gone and its own audit is recorded, but the record still says executing.
    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(false);
    const own = rebriefAbandonmentEvents(h);
    expect(own).toHaveLength(1);
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');

    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(record.auditEventSeq).toBe(own[0]!.seq);
    expect(rebriefAbandonmentEvents(h)).toHaveLength(1);
    expect(approvalCard(h, card.id).resolvedAt).not.toBeNull();
  });

  it('a crash at executing-written finishes on reconcile exactly once', async () => {
    const repo = makeFixtureRepo('oa-rebrief-crash');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    const { markerId } = await pendingRebriefFixture(h, repo, 'job-rb6');
    const created = await call(h.port, 'POST', '/api/owner-approvals', rebriefProposalBody(markerId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    // The marker first: the crash lost the execution, not the decision.
    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(true);
    expect(rebriefAbandonmentEvents(h)).toEqual([]);

    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    expect(h.ledger.listPendingRebriefs().some((row) => row.id === markerId)).toBe(false);
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(0);
    expect(rebriefAbandonmentEvents(h)).toHaveLength(1);
    expect(record.auditEventSeq).toBe(rebriefAbandonmentEvents(h)[0]!.seq);
  });
});

describe('owner approval — the recovery kinds never chain and execute nothing', () => {
  it('records the owner ruling once and leaves the stop, the job and the card alone', async () => {
    const repo = makeFixtureRepo('oa-rule-record');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'record');
    const resolutionId = 'owner-ruling-record';
    const action = await fixture.action();
    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const id = field<string>(approval, 'id');
    expect(approval).toMatchObject({ kind: 'recovery-owner-resolution', request_id: null,
      subject: { kind: 'recovery', id: fixture.subjectId, recovery_kind: 'directive' },
      expected_resolution_fingerprint: null,
      fences: { job_id: fixture.jobId, state: null, payload_hash: null, debt_generation: null } });
    expect(field<string>(approval, 'resolution_id')).toBe(resolutionId);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect(card.kind).toBe(OWNER_APPROVAL_CARD_KIND['recovery-owner-resolution']);
    expect(card.decision?.ifNothing).toContain('sender withdraws it');
    // The card shows every fence the ruling is bound to, one per line.
    for (const line of [`transfer_event_seq: ${String(action['expected_transfer_event_seq'])}`,
      `subject_sha256: ${String(action['expected_subject_sha256'])}`,
      `lineage_sha256: ${String(action['expected_lineage_sha256'])}`,
      `head: ${String(action['expected_head'])}`,
      `work_revision: ${String(action['expected_work_revision'])}`,
      `contract_sha256: ${String(action['expected_contract_sha256'])}`]) {
      expect(card.detail, line).toContain(line);
    }
    await decide(h, card.id, 'approve', 'owner');

    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId);
    expect(ruling).not.toBeNull();
    const record = h.ledger.getOwnerApproval(id)!;
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(0);
    expect(record.auditEventSeq).toBe(ruling!.seq);
    // Nothing executed: the governing stop is still suspended, the job still parked, the card un-acked.
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    expect(h.ledger.getJob(fixture.jobId)?.status).toBe('parked');
    expect(h.ledger.getNotification(fixture.ownerStopCardId)?.ackedAt).toBeNull();
    expect(h.spawns).toEqual([]);
    expect(resolutionDetail(h, card.id)).toBe(`Ruling recorded (event seq ${String(ruling!.seq)}). Nothing was released, unparked, Acked or executed.`);
    // Exactly one card and no second wake: a reconcile appends nothing.
    const seqs = h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq);
    const once = h.restart();
    once.reconcile();
    once.reconcile();
    expect(h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq)).toEqual(seqs);
    expect(approvalCards(h)).toHaveLength(1);
  });

  it('a Deny records no ruling and changes nothing', async () => {
    const repo = makeFixtureRepo('oa-rule-deny');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'deny');
    const resolutionId = 'owner-ruling-deny';
    const action = await fixture.action();
    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'deny', 'owner')).status).toBe(200);
    expect(recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)).toBeNull();
    expect(countEvents(h, 'ruling.recorded')).toBe(0);
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('denied');
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    expect(h.ledger.getJob(fixture.jobId)?.status).toBe('parked');
  });

  it('refuses a ruling whose stored contract moved as stale-fence, without spending an attempt', async () => {
    const repo = makeFixtureRepo('oa-rule-stale');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stale');
    const resolutionId = 'owner-ruling-stale';
    const action = await fixture.action();
    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    // The recovery epoch moves after Gru asked: the stored ten-fence contract no longer holds.
    h.ledger.appendCustomEvent({ kind: 'job.amendment-accepted', jobId: fixture.jobId,
      payload: { note: 'fixture: the approved contract moved after the proposal' } });
    await decide(h, card.id, 'approve', 'owner');

    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.attempts).toBe(0);
    expect(record.refusal?.code).toBe('stale-fence');
    expect(record.refusal?.blockers.join(' ')).toContain('epoch');
    expect(countEvents(h, 'owner-approval.attempt-failed')).toBe(0);
    expect(countEvents(h, 'ruling.recorded')).toBe(0);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    expect((await boardCard(h, card.id))['resolutionDetail']).toBe(`Not run: stale-fence\n${record.refusal!.blockers[0]}`);
  });

  it('refuses a ruling decided by anyone but the owner and records nothing', async () => {
    const repo = makeFixtureRepo('oa-rule-decider');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'decider');
    const resolutionId = 'owner-ruling-decider';
    const action = await fixture.action();
    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, card.id, 'approve', 'gru')).status).toBe(200);
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal).toEqual({ code: 'decider-not-owner', blockers: ['decided by "gru", not "owner"'] });
    expect(countEvents(h, 'ruling.recorded')).toBe(0);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
  });

  it('a crash at executing-written finishes the ruling exactly once', async () => {
    const repo = makeFixtureRepo('oa-rule-crash');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    const fixture = await recoveryOwnerFixture(h, repo, 'crash');
    const resolutionId = 'owner-ruling-crash';
    const action = await fixture.action();
    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, card.id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    expect(recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)).toBeNull();

    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(countEvents(h, 'ruling.recorded')).toBe(1);
    expect(record.auditEventSeq).toBe(recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)?.seq);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
  });

  it('proposes the stop only once a ruling exists, then settles exactly the governing stop', async () => {
    const repo = makeFixtureRepo('oa-rule-stop');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop');
    const resolutionId = 'owner-ruling-stop';
    const action = await fixture.action();

    // No ruling yet: the stop has no fingerprint to fence, so it is refused.
    const premature = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      action, resolutionId, { expected_resolution_fingerprint: 'f'.repeat(64) }));
    expect(premature.status).toBe(409);
    expect(field<string>(premature.json, 'error')).toBe('owner_approval_not_live');
    expect(field<string>(premature.json, 'detail')).toContain('record the ruling first');

    // Record the ruling through its own card, exactly once.
    const rulingCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(rulingCreated.status, JSON.stringify(rulingCreated.json)).toBe(201);
    const rulingApproval = createdApproval(rulingCreated);
    await decide(h, approvalCard(h, field<string>(rulingApproval, 'notification_id')).id, 'approve', 'owner');
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');

    const stopCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: ruling.fingerprint }));
    expect(stopCreated.status, JSON.stringify(stopCreated.json)).toBe(201);
    const stopApproval = createdApproval(stopCreated);
    expect(stopApproval).toMatchObject({ kind: 'recovery-owner-stop', subject: { kind: 'recovery', id: fixture.subjectId } });
    expect(field<string>(stopApproval, 'expected_resolution_fingerprint')).toBe(ruling.fingerprint);
    const stopCard = approvalCard(h, field<string>(stopApproval, 'notification_id'));
    expect(stopCard.kind).toBe(OWNER_APPROVAL_CARD_KIND['recovery-owner-stop']);
    expect(stopCard.decision?.ifNothing).toContain('sender withdraws it');
    expect(stopCard.detail).toContain(`resolution_fingerprint: ${ruling.fingerprint}`);
    await decide(h, stopCard.id, 'approve', 'owner');

    // Only the governing stop settled; the parking, the card and the work are untouched.
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('settled');
    expect(h.ledger.getJob(fixture.jobId)?.status).toBe('parked');
    expect(h.ledger.getNotification(fixture.ownerStopCardId)?.ackedAt).toBeNull();
    expect(h.spawns).toEqual([]);
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(1);
    expect(countEvents(h, 'ruling.recorded')).toBe(1);
    const confirmed = h.ledger.getOwnerApproval(field<string>(stopApproval, 'id'))!;
    expect(confirmed.state).toBe('succeeded');
    expect(confirmed.attempts).toBe(0);
    expect(resolutionDetail(h, stopCard.id))
      .toBe(`Governing stop confirmed and settled (event seq ${String(confirmed.auditEventSeq)}). Parking, other holds and cards are unchanged.`);
    // One card, no second: a reconcile appends nothing and posts no new card.
    const seqs = h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq);
    const once = h.restart();
    once.reconcile();
    once.reconcile();
    expect(h.ledger.listEvents({ limit: 1_000 }).map((event) => event.seq)).toEqual(seqs);
    expect(approvalCards(h)).toHaveLength(2);
  });

  it('refuses a stop whose stored contract moved as stale-fence, and never settles an unconfirmed stop', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-stale');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-stale');
    const resolutionId = 'owner-ruling-stop-stale';
    const action = await fixture.action();
    const rulingCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(rulingCreated.status, JSON.stringify(rulingCreated.json)).toBe(201);
    const rulingApproval = createdApproval(rulingCreated);
    await decide(h, approvalCard(h, field<string>(rulingApproval, 'notification_id')).id, 'approve', 'owner');
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;

    // A stop fenced on a fingerprint that is not the recorded one cannot be proposed at all.
    const wrong = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: 'e'.repeat(64) }));
    expect(wrong.status).toBe(409);
    expect(field<string>(wrong.json, 'detail')).toContain('has no recorded ruling with fingerprint');

    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: ruling.fingerprint }));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const stopCard = approvalCard(h, field<string>(approval, 'notification_id'));
    // The contract moves after the proposal: the confirmation is refused by name, with no attempt spent.
    h.ledger.appendCustomEvent({ kind: 'job.amendment-accepted', jobId: fixture.jobId,
      payload: { note: 'fixture: the approved contract moved after the proposal' } });
    await decide(h, stopCard.id, 'approve', 'owner');
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.attempts).toBe(0);
    expect(record.refusal?.code).toBe('stale-fence');
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(0);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
  });

  it('a crash at executing-written confirms the governing stop exactly once', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-crash');
    cleanupRepos.push(repo);
    const h = await boot({ crashAt: ['executing-written'] });
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-crash');
    const resolutionId = 'owner-ruling-stop-crash';
    // The ruling is already recorded (the old route, so the crash stays on the stop):
    // the stop's own never-twice proof reads the confirmation, not the ruling.
    const recorded = await call(h.port, 'POST', `${fixture.routePath}/owner-resolution`,
      { ...(await fixture.action()), by: 'owner', confirm_intent: true, resolution_id: resolutionId, reason: RECOVERY_REASON });
    expect(recorded.status, JSON.stringify(recorded.json)).toBe(200);
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;

    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: ruling.fingerprint }));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const stopCard = approvalCard(h, field<string>(approval, 'notification_id'));
    await decide(h, stopCard.id, 'approve', 'owner');
    // The crash lost the execution, not the decision, and confirmed nothing.
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('executing');
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(0);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');

    const restarted = h.restart();
    restarted.reconcile();
    restarted.reconcile();
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(0);
    const confirmations = eventsOfKind(h, 'silas.recovery-owner-stop-confirmed');
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]!.payload).toMatchObject({ by: 'owner', subject_kind: fixture.kind,
      subject_id: fixture.subjectId, resolution_id: resolutionId, ruling_event_seq: ruling.seq });
    expect(record.auditEventSeq).toBe(confirmations[0]!.seq);
    expect(countEvents(h, 'ruling.recorded')).toBe(1);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('settled');
  });

  it('a Deny of the governing stop settles nothing', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-deny');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-deny');
    const resolutionId = 'owner-ruling-stop-deny';
    const action = await fixture.action();
    const rulingCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(rulingCreated.status, JSON.stringify(rulingCreated.json)).toBe(201);
    const rulingApproval = createdApproval(rulingCreated);
    await decide(h, approvalCard(h, field<string>(rulingApproval, 'notification_id')).id, 'approve', 'owner');
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;

    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: ruling.fingerprint }));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const stopCard = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, stopCard.id, 'deny', 'owner')).status).toBe(200);

    // Nothing ran: the governing stop is still suspended and the ruling is untouched.
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('denied');
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(0);
    expect(countEvents(h, 'ruling.recorded')).toBe(1);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    expect(h.ledger.getJob(fixture.jobId)?.status).toBe('parked');
    expect(h.ledger.getNotification(fixture.ownerStopCardId)?.ackedAt).toBeNull();
    expect(h.spawns).toEqual([]);
    expect(resolutionDetail(h, stopCard.id)).toBe('Denied by the owner; nothing was run.');
  });

  it('refuses a stop confirmation decided by anyone but the owner and records nothing', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-decider');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-decider');
    const resolutionId = 'owner-ruling-stop-decider';
    const action = await fixture.action();
    const rulingCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(rulingCreated.status, JSON.stringify(rulingCreated.json)).toBe(201);
    const rulingApproval = createdApproval(rulingCreated);
    await decide(h, approvalCard(h, field<string>(rulingApproval, 'notification_id')).id, 'approve', 'owner');
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;

    const created = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-stop',
      await fixture.action(), resolutionId, { expected_resolution_fingerprint: ruling.fingerprint }));
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const stopCard = approvalCard(h, field<string>(approval, 'notification_id'));
    expect((await decide(h, stopCard.id, 'approve', 'gru')).status).toBe(200);
    const record = h.ledger.getOwnerApproval(field<string>(approval, 'id'))!;
    expect(record.state).toBe('refused');
    expect(record.refusal).toEqual({ code: 'decider-not-owner', blockers: ['decided by "gru", not "owner"'] });
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(0);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
  });

  it('replays the same stop proposal and answers a second key as pending', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-replay');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-replay');
    const resolutionId = 'owner-ruling-stop-replay';
    const action = await fixture.action();
    const rulingCreated = await call(h.port, 'POST', '/api/owner-approvals', recoveryProposalBody('recovery-owner-resolution', action, resolutionId));
    expect(rulingCreated.status, JSON.stringify(rulingCreated.json)).toBe(201);
    const rulingApproval = createdApproval(rulingCreated);
    await decide(h, approvalCard(h, field<string>(rulingApproval, 'notification_id')).id, 'approve', 'owner');
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;

    const body = recoveryProposalBody('recovery-owner-stop', await fixture.action(), resolutionId,
      { expected_resolution_fingerprint: ruling.fingerprint });
    const created = await call(h.port, 'POST', '/api/owner-approvals', body);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    // The same key and the same body is the same proposal, never a second card.
    const replayed = await call(h.port, 'POST', '/api/owner-approvals', body);
    expect(replayed.status).toBe(200);
    expect(createdApproval(replayed)).toMatchObject({ id: field<string>(approval, 'id'), state: 'proposed' });
    // A different key for the same live subject is pending, never a second card.
    const second = await call(h.port, 'POST', '/api/owner-approvals', { ...body, idempotency_key: 'a-second-stop-key' });
    expect(second.status).toBe(409);
    expect(field<string>(second.json, 'error')).toBe('owner_approval_pending');
    expect(approvalCards(h)).toHaveLength(2);

    await decide(h, approvalCard(h, field<string>(approval, 'notification_id')).id, 'approve', 'owner');
    expect(h.ledger.getOwnerApproval(field<string>(approval, 'id'))?.state).toBe('succeeded');
    expect(countEvents(h, 'silas.recovery-owner-stop-confirmed')).toBe(1);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('settled');
  });

  it('the old by:owner routes still record the ruling and confirm the same stop', async () => {
    const repo = makeFixtureRepo('oa-rule-stop-old-route');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'stop-old-route');
    const resolutionId = 'owner-ruling-stop-old-route';
    // The owner's own call, unchanged: the ruling first (the ten fences only).
    const fences = async (): Promise<Record<string, unknown>> => {
      const { recovery_kind: _recoveryKind, ...rest } = await fixture.action();
      return rest;
    };
    const ruled = await call(h.port, 'POST', `${fixture.routePath}/owner-resolution`,
      { ...(await fences()), by: 'owner', confirm_intent: true, resolution_id: resolutionId, reason: RECOVERY_REASON });
    expect(ruled.status, JSON.stringify(ruled.json)).toBe(200);
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId)!;
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    // ...then the confirmation, fenced on that ruling's own fingerprint.
    const confirmed = await call(h.port, 'POST', `${fixture.routePath}/owner-resolution/confirm-stop`,
      { ...(await fences()), by: 'owner', confirm_intent: true, resolution_id: resolutionId, reason: RECOVERY_REASON,
        expected_resolution_fingerprint: ruling.fingerprint });
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
    const confirmations = eventsOfKind(h, 'silas.recovery-owner-stop-confirmed');
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]!.payload).toMatchObject({ by: 'owner', subject_kind: fixture.kind,
      subject_id: fixture.subjectId, resolution_id: resolutionId, ruling_event_seq: ruling.seq });
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('settled');
    // The owner's own route is not the card mechanism: no approval, no card, no spawn.
    expect(approvalCards(h)).toEqual([]);
    expect(h.spawns).toEqual([]);
  });

  it('records the ruling of a re-brief recovery subject through its own card', async () => {
    const repo = makeFixtureRepo('oa-rule-rebrief');
    cleanupRepos.push(repo);
    const h = await boot();
    const fixture = await recoveryOwnerFixture(h, repo, 'rebrief-rule', 'rebrief');
    const resolutionId = 'owner-ruling-rebrief';
    const body = recoveryProposalBody('recovery-owner-resolution', await fixture.action(), resolutionId);
    const created = await call(h.port, 'POST', '/api/owner-approvals', body);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const approval = createdApproval(created);
    const id = field<string>(approval, 'id');
    // The contract's own kind names the subject shape, and the card prints it.
    expect(approval).toMatchObject({ kind: 'recovery-owner-resolution', request_id: null,
      subject: { kind: 'recovery', id: fixture.subjectId, recovery_kind: 'rebrief' } });
    const card = approvalCard(h, field<string>(approval, 'notification_id'));
    expect(card.kind).toBe(OWNER_APPROVAL_CARD_KIND['recovery-owner-resolution']);
    expect(card.detail).toContain(`Gru proposes recording the owner ruling for rebrief ${fixture.subjectId} (approval ${id}).`);
    expect(card.detail).toContain('recovery_kind: rebrief');
    // The same key and body is the same proposal; a different key is pending.
    const replayed = await call(h.port, 'POST', '/api/owner-approvals', body);
    expect(replayed.status).toBe(200);
    expect(createdApproval(replayed)).toMatchObject({ id, state: 'proposed' });
    const second = await call(h.port, 'POST', '/api/owner-approvals', { ...body, idempotency_key: 'a-second-rebrief-ruling-key' });
    expect(second.status).toBe(409);
    expect(field<string>(second.json, 'error')).toBe('owner_approval_pending');
    expect(approvalCards(h)).toHaveLength(1);

    await decide(h, card.id, 'approve', 'owner');
    // The marker identity is what the ruling was recorded under, and nothing ran.
    const ruling = recordedRuling(h, fixture.kind, fixture.subjectId, resolutionId);
    expect(ruling).not.toBeNull();
    expect(countEvents(h, 'ruling.recorded')).toBe(1);
    expect(eventsOfKind(h, 'ruling.recorded')[0]!.payload).toMatchObject({ by: 'owner', subject_kind: 'rebrief',
      subject_id: fixture.subjectId, resolution_id: resolutionId });
    const record = h.ledger.getOwnerApproval(id)!;
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(0);
    expect(record.auditEventSeq).toBe(ruling!.seq);
    expect(h.ledger.getObligation(fixture.targetId)?.state).toBe('suspended');
    expect(h.ledger.getJob(fixture.jobId)?.status).toBe('parked');
    expect(h.ledger.getNotification(fixture.ownerStopCardId)?.ackedAt).toBeNull();
    expect(h.spawns).toEqual([]);
    expect(resolutionDetail(h, card.id)).toBe(`Ruling recorded (event seq ${String(ruling!.seq)}). Nothing was released, unparked, Acked or executed.`);
  });
});
