import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import type { GruCommandConfig } from '../config.js';
import type { LogLevel } from '../logger.js';
import type { LedgerApi } from '../ledger/api.js';
import type { WorktreePort } from '../dispatch/worktree-port.js';
import { isJobTerminal } from '../ledger/states.js';
import { RecordNotFound } from '../ledger/api.js';
import { loadWorktreeManifest, MANIFEST_PATH, RESERVED_CAPTURE_SCOPE, RESERVED_VERIFY_SCOPE, VERIFY_SCOPE_NAME } from '../worktrees/manifest.js';
import {
  checkJobMayDeclare,
  checkJobVerifyScopeCommand,
  checkJobVerifyScopeName,
  checkNotManifestScope,
  JobScopeRunRevisions,
  JobVerifyScopeRefusal,
  MANIFEST_DEFAULT_SCOPE,
  jobVerifyScopeJson,
  jobVerifyScopeLintJson,
  answeredLintJson,
  isRegistrableScopeName,
  jobScopeHistoryRepo,
  lintJobVerifyScope,
} from './job-scopes.js';
import { isLaneToken, LANE_TOKEN_ENV } from '../worktrees/lane-provenance.js';
import { bearerOf, isJobTokenShaped, type JobTokenAuthority } from '../job-token.js';
import { repoModeResolver } from '../game/mode.js';
import { recordChecklistEvidence } from '../game/checklist-actions.js';
import { checklistEventSetFromLedger, evaluateChecklist, GameChecklistError } from '../game/checklist.js';
import { renderChecklistText } from '../game/checklist-render.js';
import {
  VerificationCancelledError,
  VerificationDuplicateError,
  VerificationLockTimeoutError,
  VerificationRequestConflictError,
  VerificationScheduler,
  isValidVerificationRequestId,
  maskedEventPayload,
  readCheckoutHead,
  readGitState,
  type VerificationAttemptState,
  type VerificationAttemptStatus,
  type VerificationCancelJobOutcome,
  type VerificationLease,
  type VerificationProgress,
  type VerificationQueueView,
  type VerificationRunSpec,
  type VerificationSchedulerOptions,
} from './scheduler.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Verification HTTP surface (contention fix, 2026-09-22): the lane-facing
 * door to the scheduler. `POST /api/verify {job_id, scope}` resolves the
 * job's active lane worktree, resolves the scope's command (the project's
 * standing scopes in its `.gru-command/worktree.toml` first, then the job's
 * own registered scopes, #665), and runs it under the GLOBAL test
 * budget — streaming NDJSON progress (queued → started → output* →
 * completed | error) until the run settles. Every run is recorded to the
 * ledger so review's tests lens consumes recorded evidence, not pasted
 * reports. Lock-wait timeouts surface as a typed `error` frame (and a
 * `verification.lock-timeout` ledger record) — never a silent hang.
 *
 * Single-flight + reconcile (issue #159): an optional client `request_id`
 * gives the submission durable identity; identical (job, lane, scope, head,
 * command) submissions share one producer and a duplicate stream attaches.
 * `GET /api/verify/status` answers accepted/running/completed/unknown by
 * request identity so a lost response is reconciled, never replayed blind.
 *
 * Idle-stream keepalive (incident 2026-10-09): the response body emits an
 * application-level `ping` frame whenever no producer frame has been written
 * for {@link VERIFY_HEARTBEAT_MS}, so a queued slot wait or a quiet producer
 * can never leave the body silent past a streaming client's 300 s default
 * body-idle timeout. The ping is transport liveness only — never producer
 * output, never a terminal frame, and never written after `completed`/`error`.
 */

export interface VerificationServerOptions {
  readonly config: GruCommandConfig;
  readonly ledger: LedgerApi;
  readonly worktrees: WorktreePort;
  /** The service's one game-repository lookup (gameRepoLookup: config repos
   * plus the repositories of plans the owner marked a game). Left out, the
   * config's `[game_dev] repos` alone decide. */
  readonly isGameRepo?: (repo: string) => boolean;
  /** Test seam: an externally-owned scheduler (started/disposed here too). */
  readonly scheduler?: VerificationScheduler;
  /**
   * Transport heartbeat cadence in milliseconds (test seam; default
   * {@link VERIFY_HEARTBEAT_MS}). Must be a positive integer whose worst-case
   * idle gap (`2 × heartbeatMs`) stays strictly under the client's
   * {@link VERIFY_CLIENT_BODY_IDLE_TIMEOUT_MS}, and at least 10 ms: disabling
   * it, flooding it, or setting it above that bound, is exactly the defect
   * this guards against, so an unusable cadence is refused loudly rather
   * than silently accepted. The guard enforces the hard bounds; the shipped
   * 15,000 ms default keeps an order-of-magnitude margin (≈30 s worst case),
   * and a consumer that configures a non-default HTTP body timeout is not
   * covered by this guard.
   */
  readonly heartbeatMs?: number;
  /** Readies the job's lanes once its run holds a verification slot and
   * before its command spawns (#427: restores a slim lane), so restores
   * are bounded by `max_concurrent` and the slot shows the job busy the
   * whole time. The signal is the run's: a cancelled run — the server is
   * disposed, or the job's own verification is cancelled by
   * {@link VerificationServer.cancelJob} — ends the restore's setup. It
   * must not reject; when it does, the run still goes ahead. */
  readonly ensureReady?: (jobId: string, signal: AbortSignal) => Promise<void>;
  /** Job tokens minted by this service boot (#746): lets a game lane record
   * its own job's checklist evidence with GRU_JOB_TOKEN instead of the
   * instance token. Without it, only the instance bearer is accepted. */
  readonly jobTokens?: Pick<JobTokenAuthority, 'jobOf'>;
  readonly log?: Log;
}

export interface VerificationServer {
  /** First-mounted hook: claims POST /api/verify, GET /api/verify/status,
   * POST /api/verify/cancel, and a job's own scopes (#665):
   * PUT /api/verify/jobs/<job>/scopes/<name> and GET /api/verify/jobs/<job>/scopes. */
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
  /** Board health row (board UX v4): live lock/queue/budget counters. */
  view(): VerificationQueueView;
  /** True while a verification of the job is being readied, queued or
   * running (#427: a lane is idle for slimming only when this is false). */
  jobHasRun(jobId: string): boolean;
  /** Stop the job's scheduled verification (issue #559): abort a queued
   * wait, end a readying run before it spawns, SIGTERM → SIGKILL a running
   * one. `stopped` only on process-group absence, never on intent. */
  cancelJob(
    jobId: string,
    input: { readonly by: string; readonly reason: string },
  ): Promise<VerificationCancelJobOutcome>;
  /** The global budget's lease primitives, for a holder that spawns its own
   * command (#427 onboarding proof): one FIFO slot under the same lock-wait
   * timeout, and the per-run worker share to hand that command. */
  budget(): VerificationBudget;
  dispose(): Promise<void>;
}

/** One slot of the global verification budget, held by its caller. */
export interface VerificationBudget {
  acquire(spec: VerificationRunSpec): Promise<VerificationLease>;
  /** Bind the pid and argv of the command the holder spawned to its slot,
   * persisted as a scheduler run's child is: a restart then judges an
   * orphaned slot by that pid's liveness (by its whole process group when
   * it `leadsGroup`) instead of releasing it as runner-less, and the argv
   * tells the holder the pid is still its own. */
  bindPid(lease: VerificationLease, pid: number, processCommand: string, opts?: { readonly leadsGroup?: boolean }): void;
  /** Slots of `scope` an earlier process left, still held for a live pid. */
  restored(scope: string): readonly { readonly lease: VerificationLease; readonly pid: number; readonly processCommand: string | null }[];
  /** Judge the slots an earlier process left now (the scheduler's stale
   * check): one whose pid and group are gone, or past the age limit, is
   * released. */
  reconcileStale(): void;
  release(lease: VerificationLease): void;
  readonly workersPerRun: number;
  /** The scheduler's age limit: a slot held this long after its grant is
   * released as stale at the next stale check. */
  readonly ageLimitMs: number;
}

/**
 * The scope an onboarding proof (#427) holds its budget slot under. A proof
 * is never a verification of its job: the scheduler's record callback drops
 * every event that names this scope, so no `verification.*` event exists for
 * a proof and the job's verification fences never see one.
 */
export const ONBOARDING_PROOF_SCOPE = RESERVED_VERIFY_SCOPE;

/** The scope GC's PR media camera holds its budget slot under: like an
 * onboarding proof, a camera run is never verification evidence, so the
 * scheduler's records of it are dropped (docs/PR-MEDIA.md). */
export const PR_MEDIA_CAMERA_SCOPE = RESERVED_CAPTURE_SCOPE;

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Transport heartbeat cadence (idle-stream keepalive incident, 2026-10-09).
 *
 * A queued slot wait can legitimately last `lock_wait_timeout_ms` (900 s) as a
 * FLOOR, or longer while the runs ahead of it are still inside their own
 * bounds (one `run_timeout_ms` plus its kill grace — issue #537),
 * and a quiet producer can be silent for minutes, while a streaming HTTP
 * client's default body-idle timeout is 300 s (Node 22 / undici built-in
 * `bodyTimeout`): the observer saw queued and quiet-running `/api/verify`
 * streams aborted at a ~301 s silent gap even though the producer kept
 * running. The response body therefore emits an application-level liveness
 * frame whenever it has been silent for one interval, so a valid stream is
 * never truncated for being idle. Idle is measured from `writeHead`; the
 * worst-case gap is 2 × interval (~30 s), an order of magnitude under the
 * client limit.
 */
export const VERIFY_HEARTBEAT_MS = 15_000;

/**
 * The streaming client's default HTTP body-idle timeout (Node 22 / undici
 * `bodyTimeout`). The heartbeat exists to stay strictly under it: a body
 * frame that lands just AFTER a tick skips that tick's ping, so the usable
 * cadence must satisfy `2 × heartbeatMs < this`. Source: the incident report
 * `verify-queued-capture-loss-investigation-20261009` pins Node 22.22.0 /
 * bundled undici 6.23.0's default `bodyTimeout` of 300,000 ms.
 */
export const VERIFY_CLIENT_BODY_IDLE_TIMEOUT_MS = 300_000;

/**
 * Application-level keepalive (same idiom as the chat/board surfaces' `ping`):
 * proves the stream is alive while no producer frame exists. It carries no
 * run identity and no output — it is transport liveness, never producer
 * output, and never a terminal frame.
 */
export interface PingFrame {
  readonly type: 'ping';
}

/** The typed admission failure the surface writes when `scheduler.run` throws. */
export interface VerificationErrorFrame {
  readonly type: 'error';
  readonly code: string;
  readonly detail: string;
  readonly [field: string]: unknown;
}

/**
 * Every frame the `/api/verify` NDJSON stream can carry: the scheduler's
 * progress frames, the transport-liveness {@link PingFrame}, and the typed
 * admission {@link VerificationErrorFrame}. `writeFrame` is typed to exactly
 * this union, so the stream vocabulary is compiler-enforced.
 */
export type VerificationStreamFrame = VerificationProgress | PingFrame | VerificationErrorFrame;

function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(`${JSON.stringify(body)}\n`);
}

function strField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optStrField(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** The scope a request runs when it names none (a manifest scope: a job
 * never registers it, #665). */
export const DEFAULT_VERIFY_SCOPE = MANIFEST_DEFAULT_SCOPE;

/** The header a job-scope declaration carries its lane's token in (#665). */
export const LANE_TOKEN_HEADER = 'x-gru-lane-token';

export function createVerificationServer(options: VerificationServerOptions): VerificationServer {
  const log = options.log ?? (() => {});
  const heartbeatMs = options.heartbeatMs ?? VERIFY_HEARTBEAT_MS;
  if (
    !Number.isInteger(heartbeatMs) ||
    heartbeatMs < 10 ||
    2 * heartbeatMs >= VERIFY_CLIENT_BODY_IDLE_TIMEOUT_MS
  ) {
    throw new Error(
      `verification heartbeat must be an integer of milliseconds in [10, ${String(
        Math.ceil(VERIFY_CLIENT_BODY_IDLE_TIMEOUT_MS / 2) - 1,
      )}] with a worst-case idle gap (2 × heartbeat) strictly under the client's ` +
        `${String(VERIFY_CLIENT_BODY_IDLE_TIMEOUT_MS)} ms body-idle limit, got ${String(heartbeatMs)} — ` +
        'a disabled, flooded or oversized heartbeat reintroduces or worsens the idle-body problem',
    );
  }
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const ledger = options.ledger;
  const worktrees = options.worktrees;
  /**
   * Every response heartbeat THIS server owns. Per-response cleanup
   * (terminal/close/finally) is not enough: a back-pressured sink can hold
   * scheduler fan-out open, so a run may never settle and 'finally' may
   * never run. dispose() stops them all before awaiting the scheduler.
   */
  const responseHeartbeats = new Set<ReturnType<typeof setInterval>>();
  /** Requests per job from their arrival until their run settles: the
   * scheduler knows a run only once it is submitted (#427). */
  const requestsByJob = new Map<string, number>();
  /** #665: the job-scope revision of each run in flight, by run id. */
  const scopeRevisionByRun = new JobScopeRunRevisions();
  /** #665: the job scope a request resolved, set only while it is handed to
   * the scheduler, which records the run's `verification.requested` within
   * that same call. */
  let resolvingScope: { readonly jobId: string; readonly scope: string; readonly revision: number } | null = null;

  const scheduler =
    options.scheduler ??
    new VerificationScheduler({
      storageDir: join(options.config.dataDir, 'verify'),
      limits: {
        maxConcurrent: options.config.verify.maxConcurrent,
        workerBudget: options.config.verify.workerBudget,
        lockWaitTimeoutMs: options.config.verify.lockWaitTimeoutMs,
        runTimeoutMs: options.config.verify.runTimeoutMs,
        longScopes: options.config.verify.longScopes,
      },
      // #637: a queued run whose lane moved past its head stops fencing it.
      readLaneHead: readCheckoutHead,
      record: (event) => {
        // An onboarding proof's slot (a lock-wait timeout, a stale release)
        // is never the job's verification evidence. A stale release is
        // still worth a warn: a slot was held for a proof that is gone.
        if (event.payload['scope'] === ONBOARDING_PROOF_SCOPE) {
          if (event.kind === 'verification.stale-released') {
            log('warn', 'onboarding proof: a budget slot an earlier run left was released (not verification evidence)', { job: event.jobId, ...event.payload });
          }
          return;
        }
        if (event.payload['scope'] === PR_MEDIA_CAMERA_SCOPE) {
          if (event.kind === 'verification.stale-released' || event.kind === 'verification.lock-timeout') {
            log('warn', 'pr media camera: a budget slot event (not verification evidence)', { kind: event.kind, job: event.jobId, ...event.payload });
          }
          return;
        }
        // #665: every record of a run of a job's own scope carries the
        // revision it ran, taken when the request resolved it, so a review
        // never matches runs to revisions after the fact. Any record that
        // ends the run drops its entry, a duplicate no-start included.
        const runId = typeof event.payload['run_id'] === 'string' ? event.payload['run_id'] : null;
        const resolved = resolvingScope !== null && resolvingScope.jobId === event.jobId && resolvingScope.scope === event.payload['scope']
          ? resolvingScope.revision : null;
        const revision = scopeRevisionByRun.record(event.kind, runId, resolved);
        if (event.kind === 'verification.no-start' && ledger.hasJobEventWithPayloadValues(event.jobId, ['verification.no-start'],
          [{ key: 'run_id', value: String(event.payload['run_id']) }], 0)) return;
        // The scheduler hands the event over with its command lines masked once
        // (#534), at its record boundary: the ledger never holds a credential in a
        // command line it records. They are not masked again here, because masking
        // is not idempotent for every shape and a second pass would corrupt the
        // line the readback binds to.
        ledger.appendCustomEvent({
          kind: event.kind,
          jobId: event.jobId,
          payload: revision === undefined ? event.payload : { ...event.payload, job_scope_revision: revision },
        });
        if (event.kind === 'verification.reconciled' && event.payload['state'] === 'completed') {
          const status = scheduler.attemptStatus({ requestId: String(event.payload['request_id']) });
          if (status.state !== 'completed' || status.outcome === undefined || status.runId === null) return;
          const lane = worktrees.listWorktrees({ jobId: event.jobId }).find((row) => row.kind === 'job' && row.path === status.cwd && row.status !== 'swept');
          if (lane !== undefined) ledger.reconcileVerificationProcesses({ jobId: event.jobId, runId: status.runId,
            requestId: String(event.payload['request_id']), command: status.outcome.command, cwd: status.outcome.cwd, worktreeId: lane.id });
        }
      },
      // Lane process tracking (owner incident 2026-09-23): a verification
      // run is the orchestrator's own spawned service. Its pid is recorded
      // against the lane worktree here and reaped by the sweep on teardown
      // (evidence 'registry'); without this a leaked run paused the sweep on
      // a human ask nobody answered, for hours.
      onSpawn: ({ lease, pid, command }) => {
        trackLaneProcess(lease, pid, command, 'live');
      },
      onSettled: ({ lease, pid, command }) => {
        trackLaneProcess(lease, pid, command, 'killed');
      },
      log,
    } satisfies VerificationSchedulerOptions);
  scheduler.start();

  /** Best-effort lane-process registration; never fails the run it reports. */
  function trackLaneProcess(
    lease: VerificationLease,
    pid: number | null,
    command: string,
    state: 'live' | 'killed',
  ): void {
    if (pid === null) return;
    try {
      const lane = worktrees
        .listWorktrees({ jobId: lease.jobId })
        .find(
          (candidate) =>
            candidate.kind === 'job' && candidate.path === lease.cwd && candidate.status !== 'swept',
        );
      if (lane === undefined) return;
      // Ports that are not ledger-backed (test doubles) have no row to hold
      // the process record; nothing to protect there either.
      if (ledger.getWorktree(lane.id) === null) return;
      ledger.recordWorktreeProcesses({
        worktreeId: lane.id,
        processes: [{ pid, command, evidence: 'registry' }],
        state,
      });
    } catch (error) {
      log('error', 'verification lane process tracking failed', {
        job: lease.jobId,
        pid,
        error: String(error),
      });
    }
  }

  function authed(req: IncomingMessage, res: ServerResponse): boolean {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return false;
    }
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (.+)$/.exec(header.trim()) : null;
    const token = match === null ? null : match[1] ?? null;
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        seen += chunk.length;
        if (seen > MAX_BODY_BYTES) {
          rejected = true;
          rejectBody(new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (rejected) return;
        if (chunks.length === 0) {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            rejectBody(new Error('request body must be a JSON object'));
            return;
          }
          resolveBody(parsed as Record<string, unknown>);
        } catch (error) {
          rejectBody(new Error(`request body is not valid JSON: ${String(error)}`));
        }
      });
      req.on('error', (error) => {
        if (!rejected) rejectBody(error);
      });
    });
  }

  async function handleVerify(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authed(req, res)) return;
    const body = await readBody(req);
    const jobId = strField(body, 'job_id');
    const scope = optStrField(body, 'scope') ?? DEFAULT_VERIFY_SCOPE;
    if (scope === ONBOARDING_PROOF_SCOPE || scope === PR_MEDIA_CAMERA_SCOPE) {
      // Every event of these scopes is dropped (an onboarding proof or a
      // camera run is never verification evidence): a run under one would
      // leave no record.
      json(res, 400, {
        error: 'reserved_scope',
        detail: `verify scope "${scope}" is reserved for ${scope === ONBOARDING_PROOF_SCOPE ? "GC's onboarding proof" : "GC's PR media camera"} and cannot be requested; name the scope differently`,
      });
      return;
    }
    if (!VERIFY_SCOPE_NAME.test(scope)) {
      json(res, 400, {
        error: 'bad_scope_name',
        detail: `verify scope ${JSON.stringify(scope.slice(0, 64))} is not a scope name: a lowercase identifier (a-z, 0-9, _ and -, at most 32 characters)`,
      });
      return;
    }
    const requestId = optStrField(body, 'request_id');
    if (requestId !== undefined && !isValidVerificationRequestId(requestId)) {
      json(res, 400, {
        error: 'bad_request',
        detail: 'request_id must be 1-128 URL-safe characters ([A-Za-z0-9._:-])',
      });
      return;
    }
    const expectedHead = optStrField(body, 'expected_head');
    if (expectedHead !== undefined && !/^[0-9a-f]{40}$/iu.test(expectedHead)) {
      json(res, 400, {
        error: 'bad_request',
        detail: 'expected_head must be the full 40-character commit sha',
      });
      return;
    }

    const job = ledger.getJob(jobId);
    if (job === null) {
      json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
      return;
    }
    const lane = worktrees
      .listWorktrees({ jobId })
      .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    if (lane === undefined) {
      json(res, 409, {
        error: 'no_active_lane',
        detail: `job "${jobId}" has no active job worktree lane in the registry`,
      });
      return;
    }
    // #665: the manifest's standing scopes first, then the job's own
    // registered scopes. Only the one row a request names is read (the names
    // alone on a miss), never the job's event history.
    const manifest = loadWorktreeManifest(lane.path, log);
    const manifestVerify = manifest?.verify ?? {};
    const jobScope = ledger.getJobVerifyScope(jobId, scope);
    const manifestCommand = Object.hasOwn(manifestVerify, scope) ? manifestVerify[scope] : undefined;
    if (manifestCommand !== undefined && jobScope !== null && jobScope.command !== manifestCommand) {
      // The manifest gained a scope of this name after the job registered
      // its own (a merged base, say). Running either command silently would
      // run something the caller may not mean.
      json(res, 409, {
        error: 'scope_shadowed',
        detail:
          `verify scope "${scope}" is now declared by ${MANIFEST_PATH} and also registered by job "${jobId}" with a different ` +
          `command; the manifest's standing scope owns the name. Register the job's command under another name ` +
          `(PUT /api/verify/jobs/${jobId}/scopes/<name>) and request that, or request a name only the manifest declares`,
        scope,
      });
      return;
    }
    const command = manifestCommand ?? jobScope?.command;
    if (command === undefined) {
      const manifestScopes = Object.keys(manifestVerify).sort();
      const jobScopes = ledger.jobVerifyScopeNames(jobId);
      if (manifestScopes.length === 0 && jobScopes.length === 0) {
        json(res, 409, {
          error: 'no_verify_command',
          detail:
            `job "${jobId}" has no verify command: its repository's ${MANIFEST_PATH} declares no [verify] scope and the job ` +
            `registered none. Register the command for this job (PUT /api/verify/jobs/${jobId}/scopes/<name> with ` +
            '{"command": "…"}, or the capture helper\'s register-scope); the manifest is for standing scopes every job ' +
            'uses (e.g. full = "npm test")',
        });
        return;
      }
      json(res, 400, {
        error: 'unknown_scope',
        detail:
          `verify scope "${scope}" is declared neither by ${MANIFEST_PATH} (declared scopes: ` +
          `${manifestScopes.length === 0 ? 'none' : manifestScopes.join(', ')}) nor by job "${jobId}" (registered scopes: ` +
          `${jobScopes.length === 0 ? 'none' : jobScopes.join(', ')}). ` +
          (isRegistrableScopeName(scope)
            ? `Register it for this job (PUT /api/verify/jobs/${jobId}/scopes/${scope} with {"command": "…"}, or the capture helper's register-scope); `
            : `"${scope}" cannot be a job's own scope (it belongs to the manifest or to GC); register the job's command under another name; `) +
          'add a scope to the manifest only when every job uses it',
        declared_scopes: manifestScopes,
        job_scopes: jobScopes,
      });
      return;
    }

    // Issue #455: parking is an explicit owner hold. A NEW verification is
    // refused at the operation boundary and recorded; an attached duplicate
    // or a request_id replay is an existing producer/record, not a new
    // admission, and still reconciles below. The scope is already validated,
    // so the refusal row names a declared scope.
    const existingRequestState = (): VerificationAttemptState =>
      requestId === undefined ? 'unknown' : scheduler.attemptStatus({ requestId }).state;
    const existingRequest = (): boolean => {
      const state = existingRequestState();
      return state === 'accepted' || state === 'running' || state === 'completed';
    };
    if (job.status === 'parked') {
      if (!existingRequest()) {
        ledger.appendCustomEvent({
          kind: 'verification.refused',
          jobId,
          payload: maskedEventPayload({ scope, command, code: 'job_held', status: job.status }),
        });
        json(res, 409, {
          error: 'job_held',
          detail:
            `job "${jobId}" is parked — an explicit owner hold admits no new verification; ` +
            'resume the lane first (an existing request_id still reconciles)',
        });
        return;
      }
    }

    // Exact-head evidence (issue #159): when the caller names the head it
    // intends to verify, a lane that moved is refused before any producer
    // exists. The run itself still binds the true head it reads at spawn.
    // Issue #554: a re-submit whose request_id is already accepted, running
    // or completed is an existing producer/record — a reconnect after a
    // headers timeout — and is never refused as a NEW head_changed
    // verification; a fresh request_id keeps the refuse-on-moved-lane rule.
    const git = readGitState(lane.path);
    if (expectedHead !== undefined && git.sha !== expectedHead && !existingRequest()) {
      json(res, 409, {
        error: 'head_changed',
        detail:
          `lane head is ${git.sha ?? 'unknown'}, expected ${expectedHead} — ` +
          'a changed head is a new verification, never a replay',
        expected_head: expectedHead,
        current_head: git.sha,
      });
      return;
    }

    // Streaming begins here: 200 + NDJSON frames. A lock-wait timeout can
    // only land as an `error` frame once the stream has started — the frame
    // is the loud surface, and the ledger carries the record.
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    });
    // Issue #554: writeHead alone does not put the header block on the wire
    // (Node flushes it with the first body write). A saturated event loop or a
    // back-pressured sibling sink can delay that first frame past a client's
    // connect+headers bound; the accept must be visible immediately. A peer
    // that vanished first has nobody to stream to — the run still proceeds and
    // the ledger records it.
    try {
      res.flushHeaders();
    } catch {
      /* the socket is already gone; writeFrame drops a dead sink */
    }
    let closed = false;
    // Terminal for THIS stream: once `completed`/`error` is written, no
    // transport frame may follow it (a post-terminal frame would be counted
    // malformed and unpromote an otherwise clean capture).
    let terminal = false;
    // Monotonic clock: a wall-clock step must never suppress a heartbeat
    // (or, worse, let a >300 s NTP jump reintroduce the truncation). The
    // idle clock starts at writeHead, so a first frame delayed past one
    // interval (e.g. an attach queued behind a back-pressured sibling) still
    // gets a ping rather than an unbounded silent body.
    let lastBodyWriteAt = performance.now();
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    // One ping write in flight at a time: a tick must not stack drain/close
    // listeners on a stalled socket (Node warns past ten).
    let heartbeatWritePending = false;
    const stopHeartbeat = (): void => {
      if (heartbeat === null) return;
      clearInterval(heartbeat);
      responseHeartbeats.delete(heartbeat);
      heartbeat = null;
    };
    res.on('close', () => {
      closed = true;
      stopHeartbeat();
    });
    const writeFrame = async (frame: VerificationStreamFrame): Promise<void> => {
      const frameType = (frame as { readonly type?: unknown }).type;
      if (frameType === 'completed' || frameType === 'error') {
        terminal = true;
        stopHeartbeat();
      }
      if (closed || res.writableEnded) return;
      const payload = `${JSON.stringify(frame)}\n`;
      try {
        if (!res.write(payload)) {
          await new Promise<void>((resolveDrain) => {
            res.once('drain', () => resolveDrain());
            res.once('close', () => resolveDrain());
          });
        }
        lastBodyWriteAt = performance.now();
      } catch {
        // A synchronous write failure (write-after-end / destroyed stream /
        // serialization): stop the timer now, never leave it ticking for the
        // life of a producer that may not settle for up to run_timeout_ms.
        // A peer disconnect instead surfaces through res' `close` handler.
        closed = true;
        stopHeartbeat();
      }
    };
    // Armed before the run starts: a queued slot wait is the longest
    // legitimate silence the response can have. `unref` so the timer never
    // holds the process open on its own.
    heartbeat = setInterval(() => {
      if (closed || terminal || heartbeatWritePending || res.writableEnded) return;
      if (performance.now() - lastBodyWriteAt < heartbeatMs) return;
      heartbeatWritePending = true;
      void writeFrame({ type: 'ping' } satisfies PingFrame).finally(() => {
        heartbeatWritePending = false;
      });
    }, heartbeatMs);
    heartbeat.unref?.();
    responseHeartbeats.add(heartbeat);

    requestsByJob.set(jobId, (requestsByJob.get(jobId) ?? 0) + 1);
    const ensureReady = options.ensureReady;
    try {
      // A slim lane gets its setup back before the run (#427), once the run
      // holds its slot: restores share the verification budget, and a slim
      // cannot delete again before the command spawns. The stream is open
      // and pinged meanwhile; a failed restore is recorded by the restore
      // itself and the run goes ahead.
      // The revision of a job scope is set only for the synchronous part of
      // this call, in which the scheduler records the run's request.
      resolvingScope = manifestCommand === undefined && jobScope !== null ? { jobId, scope, revision: jobScope.revision } : null;
      let running: Promise<unknown>;
      try {
        running = scheduler.run(
        {
          jobId,
          // #645: run durations are remembered per repository and scope name;
          // a job's own scope is that job's work alone (#665).
          repo: manifestCommand !== undefined ? job.repo : jobScopeHistoryRepo(job.repo, jobId),
          scope,
          command,
          cwd: lane.path,
          head: git.sha,
          ...(requestId === undefined ? {} : { requestId }),
        },
        writeFrame,
        ensureReady === undefined ? {} : { beforeSpawn: async (signal) => { await ensureReady(jobId, signal); } },
        );
      } finally {
        resolvingScope = null;
      }
      await running;
    } catch (error) {
      if (error instanceof VerificationLockTimeoutError) {
        await writeFrame({
          type: 'error',
          code: error.code,
          detail: error.message,
          wait_ms: error.waitMs,
          active: error.active,
          queued: error.queued,
          request_id: requestId ?? null,
          started: false,
        });
      } else if (error instanceof VerificationDuplicateError) {
        await writeFrame({
          type: 'error',
          code: error.code,
          detail: error.message,
          run_id: error.runId,
          state: error.state,
          request_id: requestId ?? null,
        });
      } else if (error instanceof VerificationRequestConflictError) {
        await writeFrame({
          type: 'error',
          code: error.code,
          detail: error.message,
          request_id: error.requestId,
        });
      } else if (error instanceof VerificationCancelledError) {
        await writeFrame({
          type: 'error',
          code: error.code,
          detail: error.message,
          request_id: requestId ?? null,
          started: false,
        });
      } else {
        await writeFrame({
          type: 'error',
          code: 'verification_failed',
          detail: String(error instanceof Error ? error.message : error),
        });
      }
    } finally {
      const pending = (requestsByJob.get(jobId) ?? 1) - 1;
      if (pending > 0) requestsByJob.set(jobId, pending);
      else requestsByJob.delete(jobId);
      stopHeartbeat();
      if (!res.writableEnded) res.end();
    }
  }

  /** Whether a repository is in game mode, through the one lookup. */
  const gameRepo = options.isGameRepo ?? ((repo: string): boolean => repoModeResolver(options.config).modeOfName(repo) === 'game');

  /** The job's live job worktree lane, or null. */
  function activeLane(jobId: string): ReturnType<WorktreePort['listWorktrees']>[number] | null {
    return worktrees.listWorktrees({ jobId }).find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept') ?? null;
  }

  /**
   * `POST /api/test-checklist/evidence` (issue #746): a game lane records one
   * bounded evidence pointer/note for an agent checklist item. Same bearer +
   * lane-token authorization as the job-scope route; GC derives the outcome
   * from the real verification / CI / media record, never from the caller.
   */
  async function handleChecklistEvidence(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return;
    }
    const bearer = bearerOf(req);
    let jobTokenJobId: string | null = null;
    if (bearer !== null && isJobTokenShaped(bearer) && !tokenMatches(bearer, tokenHash)) {
      jobTokenJobId = options.jobTokens?.jobOf(bearer) ?? null;
      if (jobTokenJobId === null) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
    } else if (bearer === null || !tokenMatches(bearer, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (error) {
      json(res, 400, { error: 'bad_request', detail: String(error instanceof Error ? error.message : error) });
      return;
    }
    let jobId: string;
    try {
      jobId = strField(body, 'job_id').trim();
    } catch (error) {
      json(res, 400, { error: 'bad_request', detail: String(error instanceof Error ? error.message : error) });
      return;
    }
    if (jobTokenJobId !== null && jobTokenJobId !== jobId) {
      json(res, 403, {
        error: 'job_token_job_mismatch',
        detail: `A job token authorizes only its own job: this token is for job "${jobTokenJobId}", not job "${jobId}".`,
      });
      return;
    }
    let owner: { readonly id: string };
    try {
      owner = checkCallerLane(req, jobId);
    } catch (error) {
      if (error instanceof JobVerifyScopeRefusal) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      throw error;
    }
    try {
      const allowed = ['job_id', 'item_id', 'head_sha', 'kind', 'verify_scope', 'run_id', 'media_id', 'url', 'note'];
      const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
      if (unknown.length > 0) {
        throw new GameChecklistError('bad_request', `unknown field(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}: allowed fields are ${allowed.join(', ')}`, 400);
      }
      const job = ledger.getJob(jobId);
      if (job === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return;
      }
      if (jobTokenJobId !== null && isJobTerminal(job.status)) {
        json(res, 403, {
          error: 'job_token_terminal',
          detail: `job "${jobId}" is finished, so its job token no longer authorizes checklist evidence.`,
        });
        return;
      }
      if (!gameRepo(job.repo)) {
        throw new GameChecklistError(
          'not_game_repo',
          `job "${jobId}" is in repository "${job.repo}", which is not a game repository (game_dev.repos, or a plan marked a game); the game test checklist is for game repositories only`,
          409,
        );
      }
      const lane = activeLane(jobId);
      if (lane === null || lane.id !== owner.id) {
        throw new GameChecklistError('no_active_lane', `job "${jobId}" has no active job worktree lane in the registry that the lane token names`, 409);
      }
      const requiredField = (field: 'item_id' | 'head_sha'): string => {
        const value = body[field];
        if (typeof value !== 'string' || value.trim() === '') {
          throw new GameChecklistError('bad_request', `${field} must be a non-empty string`, 400);
        }
        return value.trim();
      };
      const itemId = requiredField('item_id');
      const headSha = requiredField('head_sha');
      const optionalFields = ['kind', 'verify_scope', 'run_id', 'media_id', 'url', 'note'] as const;
      const optionalArgs: { [key: string]: string } = {};
      for (const field of optionalFields) {
        if (!(field in body) || body[field] === undefined) continue;
        const value = body[field];
        if (typeof value !== 'string' || value.trim() === '') {
          throw new GameChecklistError('bad_request', `${field} must be a non-empty string when present`, 400);
        }
        optionalArgs[field] = value.trim();
      }
      const state = readGitState(lane.path);
      if (state.sha === null) throw new GameChecklistError('lane_unreadable', `could not read HEAD of job "${jobId}" lane`, 409);
      if (state.sha !== headSha) {
        throw new GameChecklistError('head_mismatch', `the lane is at ${state.sha}, not ${headSha}: record evidence for the lane current committed head`, 409);
      }
      if (state.trackedDirty) throw new GameChecklistError('dirty_tree', 'the lane has uncommitted tracked changes: commit first, then record evidence for that head', 409);
      let manifest: ReturnType<typeof loadWorktreeManifest>;
      try {
        manifest = loadWorktreeManifest(lane.path, log);
      } catch (error) {
        throw new GameChecklistError('bad_manifest', `the lane ${MANIFEST_PATH} cannot be read: ${String(error instanceof Error ? error.message : error)}`, 409);
      }
      const result = recordChecklistEvidence({
        ledger,
        job: { id: job.id, repo: job.repo, prUrl: job.prUrl },
        manifest: manifest ?? { links: [], copies: [], setup: [], verify: {}, gate: { full: 'ci' }, review: { carry: true, docs: [] } },
        jobScopes: ledger.listJobVerifyScopes(jobId).map((scope) => scope.scope),
        headSha,
        itemId,
        ...(optionalArgs['run_id'] === undefined ? {} : { runId: optionalArgs['run_id'] }),
        ...(optionalArgs['media_id'] === undefined ? {} : { mediaId: optionalArgs['media_id'] }),
        ...(optionalArgs['url'] === undefined ? {} : { url: optionalArgs['url'] }),
        ...(optionalArgs['note'] === undefined ? {} : { note: optionalArgs['note'] }),
        ...(optionalArgs['kind'] === undefined ? {} : { declaredKind: optionalArgs['kind'] }),
        ...(optionalArgs['verify_scope'] === undefined ? {} : { declaredVerifyScope: optionalArgs['verify_scope'] }),
      });
      json(res, 201, {
        recorded: true,
        job_id: jobId,
        item_id: result.payload.itemId,
        kind: result.payload.kind,
        outcome: result.payload.outcome,
        head_sha: result.payload.headSha,
        ...(result.payload.runId === undefined ? {} : { run_id: result.payload.runId }),
        ...(result.payload.mediaId === undefined ? {} : { media_id: result.payload.mediaId }),
      });
    } catch (error) {
      if (error instanceof GameChecklistError) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      if (error instanceof JobVerifyScopeRefusal) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      if (error instanceof RecordNotFound) {
        json(res, 404, { error: 'job_not_found', detail: error.message });
        return;
      }
      throw error;
    }
  }

  /**
   * `GET /api/test-checklist/jobs/<job>` (#749 review, improvement 5): the
   * job's live game test checklist, for its own minion (its job token) or the
   * owner (the instance token). A frozen checklist is evaluated at the lane's
   * current HEAD, so the minion sees what the gate would see for the commit it
   * is on: evidence for an older head reads stale. Verify and CI checks show
   * what GC has bound so far; GC binds them itself at freeze and at READY.
   * Read-only: it records nothing.
   */
  function handleLiveChecklist(req: IncomingMessage, res: ServerResponse, jobId: string): void {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return;
    }
    const bearer = bearerOf(req);
    if (bearer !== null && isJobTokenShaped(bearer) && !tokenMatches(bearer, tokenHash)) {
      const tokenJob = options.jobTokens?.jobOf(bearer) ?? null;
      if (tokenJob === null) {
        json(res, 401, { error: 'unauthorized' });
        return;
      }
      if (tokenJob !== jobId) {
        json(res, 403, {
          error: 'job_token_job_mismatch',
          detail: `A job token authorizes only its own job: this token is for job "${tokenJob}", not job "${jobId}".`,
        });
        return;
      }
    } else if (bearer === null || !tokenMatches(bearer, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    const job = ledger.getJob(jobId);
    if (job === null) {
      json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
      return;
    }
    if (!gameRepo(job.repo)) {
      json(res, 409, {
        error: 'not_game_repo',
        detail: `job "${jobId}" is in repository "${job.repo}", which is not a game repository (game_dev.repos, or a plan marked a game); the game test checklist is for game repositories only`,
      });
      return;
    }
    try {
      const events = checklistEventSetFromLedger(ledger, jobId, { requireChecklist: true })!;
      const lane = activeLane(jobId);
      const laneHead = lane === null ? null : readGitState(lane.path).sha;
      const head = events.checklist.source === 'review' ? laneHead ?? events.checklist.headSha : null;
      const view = evaluateChecklist(events, { headSha: head });
      json(res, 200, {
        job_id: jobId,
        source: events.checklist.source,
        head_sha: head,
        checklist_head_sha: events.checklist.headSha,
        checklist: view,
        text: renderChecklistText(view),
      });
    } catch (error) {
      if (error instanceof GameChecklistError) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      throw error;
    }
  }

  /**
   * `PUT /api/verify/jobs/<job>/scopes/<name> {"command": "…"}` (#665): the
   * job declares one of its own verify scopes, from inside its own lane. The
   * request carries that lane's token ({@link LANE_TOKEN_HEADER}, from the
   * `GRU_LANE_TOKEN` every session GC spawns in a lane has, #486); a request
   * without it, or with another lane's, is refused, so one job's session
   * cannot declare or replace another job's scopes. Also refused, with a
   * reason: a bad or reserved name, a bad command, an unknown, finished or
   * parked job, a job with no active lane, and a name the lane's manifest
   * declares. The scope lint runs on the command text only (no lane file is
   * read) and its findings come back and are recorded, never refusing. 201
   * for a new name, 200 for a re-declaration (`changed` false when the
   * command is the same).
   */
  async function handleDeclareScope(req: IncomingMessage, res: ServerResponse, jobId: string, scope: string): Promise<void> {
    if (!authed(req, res)) return;
    // The caller's lane first, before the job, the name or the command is
    // looked at: nothing is parsed for a caller that is not the job's own
    // lane, and a refusal never says whether the job exists.
    let owner: { readonly id: string };
    try {
      owner = checkCallerLane(req, jobId);
    } catch (error) {
      req.resume();
      if (error instanceof JobVerifyScopeRefusal) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      throw error;
    }
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (error) {
      json(res, 400, { error: 'bad_request', detail: String(error instanceof Error ? error.message : error) });
      return;
    }
    const unknown = Object.keys(body).filter((key) => key !== 'command');
    if (unknown.length > 0) {
      json(res, 400, { error: 'bad_request', detail: `unknown field(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}: the body is {"command": "…"}` });
      return;
    }
    try {
      checkJobVerifyScopeName(scope);
      const command = checkJobVerifyScopeCommand(body['command']);
      const job = ledger.getJob(jobId);
      if (job === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return;
      }
      checkJobMayDeclare(job, isJobTerminal(job.status));
      const lane = activeLane(jobId);
      if (lane === null || lane.id !== owner.id) {
        json(res, 409, {
          error: 'no_active_lane',
          detail: `job "${jobId}" has no active job worktree lane in the registry that the lane token names; a job scope runs in that lane, so it is registered while the lane exists`,
        });
        return;
      }
      let manifestScopes: readonly string[];
      try {
        manifestScopes = Object.keys(loadWorktreeManifest(lane.path, log)?.verify ?? {});
      } catch (error) {
        json(res, 409, {
          error: 'bad_manifest',
          detail: `the lane's ${MANIFEST_PATH} cannot be read, so a clash with its scopes cannot be ruled out: ${String(error instanceof Error ? error.message : error)}`,
        });
        return;
      }
      checkNotManifestScope(scope, manifestScopes);
      const { findings, lint } = lintJobVerifyScope(scope, command);
      const { declared, previous, changed } = ledger.declareJobVerifyScope({ jobId, scope, command, lint });
      // A run admitted before this declaration keeps its own command (the
      // dedupe key holds it); the next request of the scope runs this one.
      const inFlight = changed ? scheduler.attemptStatus({ jobId, scope }) : null;
      const stale = inFlight !== null && (inFlight.state === 'accepted' || inFlight.state === 'running') &&
        inFlight.command !== null && inFlight.command !== declared.command;
      log('info', 'verify scope declared', { job: jobId, scope, revision: declared.revision, changed, findings: findings.length });
      json(res, previous === null ? 201 : 200, {
        job_id: jobId,
        ...jobVerifyScopeJson(declared),
        // The worker is told each finding (capped); the ledger keeps counts.
        lint: changed ? answeredLintJson(declared.lint, findings) : jobVerifyScopeLintJson(declared.lint),
        changed,
        previous: previous === null || !changed ? null : { revision: previous.revision, command_sha256: previous.commandSha256 },
        in_flight: stale && inFlight !== null
          ? {
              state: inFlight.state,
              run_id: inFlight.runId,
              detail: 'a run of this scope admitted before this declaration keeps the command it was admitted with; ' +
                'a new request runs this revision as a separate run',
            }
          : null,
      });
    } catch (error) {
      if (error instanceof JobVerifyScopeRefusal) {
        json(res, error.status, { error: error.code, detail: error.message });
        return;
      }
      if (error instanceof RecordNotFound) {
        json(res, 404, { error: 'job_not_found', detail: error.message });
        return;
      }
      throw error;
    }
  }

  /** The lane a declaration comes from, which must be one of `jobId`'s
   * unswept job lanes: its lane token is missing, or is another lane's, and
   * the request is refused (#486 provenance). Looks at nothing else. */
  function checkCallerLane(req: IncomingMessage, jobId: string): { readonly id: string } {
    const header = req.headers[LANE_TOKEN_HEADER];
    const token = typeof header === 'string' ? header.trim() : '';
    if (token === '') {
      throw new JobVerifyScopeRefusal(403, 'lane_token_required',
        `this job route is called from inside the job's own lane: send that lane's token (the ${LANE_TOKEN_ENV} variable every session GC ` +
        `spawns in a lane carries) in the ${LANE_TOKEN_HEADER} header`);
    }
    const owner = isLaneToken(token) ? ledger.findWorktreeByLaneToken(token) : null;
    if (owner === null || owner.status === 'swept' || owner.kind !== 'job' || owner.jobId !== jobId) {
      throw new JobVerifyScopeRefusal(403, 'lane_token_mismatch',
        `the ${LANE_TOKEN_HEADER} sent is not the token of job "${jobId}"'s active lane, so the request does not come from that job's ` +
        'own sessions: a lane acts only for its own job');
    }
    return { id: owner.id };
  }

  /** `GET /api/verify/jobs/<job>/scopes` (#665): the job's registered
   * scopes, for any job state, and the names its lane's manifest declares
   * (null with no active lane). */
  function handleListScopes(req: IncomingMessage, res: ServerResponse, jobId: string): void {
    if (!authed(req, res)) return;
    if (ledger.getJob(jobId) === null) {
      json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
      return;
    }
    const lane = activeLane(jobId);
    let manifestScopes: readonly string[] | null = null;
    let manifestError: string | null = null;
    if (lane !== null) {
      try {
        manifestScopes = Object.keys(loadWorktreeManifest(lane.path, log)?.verify ?? {}).sort();
      } catch (error) {
        manifestError = String(error instanceof Error ? error.message : error);
      }
    }
    json(res, 200, {
      job_id: jobId,
      scopes: ledger.listJobVerifyScopes(jobId).map(jobVerifyScopeJson),
      manifest_scopes: manifestScopes,
      ...(manifestError === null ? {} : { manifest_error: manifestError }),
    });
  }

  /**
   * Reconcile surface (issue #159): never streams a producer. `unknown` is
   * a real answer — the client learns its submission has no record instead
   * of replaying it blind.
   */
  function handleStatus(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!authed(req, res)) return;
    const requestId = url.searchParams.get('request_id') ?? undefined;
    const jobId = url.searchParams.get('job_id') ?? undefined;
    if ((requestId ?? '') === '' && (jobId ?? '') === '') {
      json(res, 400, {
        error: 'bad_request',
        detail: 'request_id or job_id query parameter is required',
      });
      return;
    }
    if (requestId !== undefined && !isValidVerificationRequestId(requestId)) {
      json(res, 400, { error: 'bad_request', detail: 'request_id is not a valid identity' });
      return;
    }
    const scope = url.searchParams.get('scope') ?? undefined;
    const cwd = url.searchParams.get('cwd') ?? undefined;
    const head = url.searchParams.get('head') ?? undefined;
    const status: VerificationAttemptStatus = scheduler.attemptStatus({
      ...(requestId === undefined ? {} : { requestId }),
      ...(jobId === undefined ? {} : { jobId }),
      ...(scope === undefined ? {} : { scope }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(head === undefined ? {} : { head }),
    });
    json(res, 200, status);
  }

  /**
   * `POST /api/verify/cancel {job_id, by, reason}` (issue #559): the owner
   * surface a producer stop or a bin rides to end a job's scheduled
   * verification. It never starts work, so it is not a `job_held` bypass;
   * it refuses a lane that is not stopping, binning or closing out, because a
   * working lane's own run is that lane's evidence, not the owner's to
   * discard.
   */
  async function handleCancel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!authed(req, res)) return;
    const body = await readBody(req);
    let jobId: string;
    let by: string;
    let reason: string;
    try {
      jobId = strField(body, 'job_id');
      by = strField(body, 'by');
      reason = strField(body, 'reason');
    } catch (error) {
      json(res, 400, { error: 'bad_request', detail: String(error instanceof Error ? error.message : error) });
      return;
    }
    const job = ledger.getJob(jobId);
    if (job === null) {
      json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
      return;
    }
    // A parked lane whose stop pass asked for or could not prove the physical
    // stop is exactly the state a live verification blocks; a closeout is the
    // other path that must retire one; a binned lane is already terminal.
    const stopState = (ledger.latestJobEvent(jobId, 'job.execution-stop')?.payload as { readonly state?: unknown } | null)
      ?.state;
    const eligible =
      (job.status === 'parked' && (stopState === 'requested' || stopState === 'unproven')) ||
      ledger.activeCloseoutForJob(jobId) !== null ||
      job.status === 'binned';
    if (!eligible) {
      json(res, 409, {
        error: 'not_stopping',
        detail:
          `job "${jobId}" is not stopping (status ${job.status}) — a job's verification is cancelled only ` +
          'for a stop (parked with a requested/unproven stop pass), a bin, or an active closeout',
        status: job.status,
        stop_state: typeof stopState === 'string' ? stopState : null,
      });
      return;
    }
    json(res, 200, await scheduler.cancelJob(jobId, { by, reason }));
  }

  return {
    view(): VerificationQueueView {
      return scheduler.view();
    },

    jobHasRun(jobId: string): boolean {
      return (requestsByJob.get(jobId) ?? 0) > 0 || scheduler.hasRunFor(jobId);
    },

    cancelJob(jobId, input): Promise<VerificationCancelJobOutcome> {
      return scheduler.cancelJob(jobId, input);
    },

    budget(): VerificationBudget {
      return {
        acquire: (spec) => scheduler.acquire(spec),
        bindPid: (lease, pid, processCommand, opts) => scheduler.bindPid(lease, pid, processCommand, opts),
        restored: (scope) => scheduler.restoredHolders(scope),
        reconcileStale: () => { scheduler.reconcileStale(); },
        release: (lease) => scheduler.release(lease),
        get workersPerRun() {
          return scheduler.workersPerRun;
        },
        get ageLimitMs() {
          return scheduler.staleMaxAge;
        },
      };
    },

    requestHook(req, res, path): boolean {
      if (path === '/api/test-checklist/evidence') {
        if (req.method !== 'POST') {
          req.resume();
          json(res, 405, { error: 'method_not_allowed', allowed: ['POST'] });
          return true;
        }
        const startedAt = Date.now();
        handleChecklistEvidence(req, res)
          .catch((error: unknown) => {
            const message = String(error instanceof Error ? error.message : error);
            log('error', 'test checklist evidence handler failed', { path, error: message });
            if (!res.headersSent) json(res, 500, { error: 'checklist_evidence_failed', detail: message });
            else if (!res.writableEnded) res.end();
          })
          .finally(() => {
            log('info', 'test checklist evidence request', { path, status: res.statusCode, duration_ms: Date.now() - startedAt });
          });
        return true;
      }
      const checklistRoute = /^\/api\/test-checklist\/jobs\/([^/]+)$/u.exec(path);
      if (checklistRoute !== null) {
        req.resume();
        if (req.method !== 'GET') {
          json(res, 405, { error: 'method_not_allowed', allowed: ['GET'] });
          return true;
        }
        let jobId: string;
        try {
          jobId = decodeURIComponent(checklistRoute[1] ?? '');
        } catch {
          json(res, 400, { error: 'bad_request', detail: 'the job id in the path is not valid percent-encoding' });
          return true;
        }
        try {
          handleLiveChecklist(req, res, jobId);
        } catch (error) {
          const message = String(error instanceof Error ? error.message : error);
          log('error', 'live test checklist handler failed', { path, error: message });
          if (!res.headersSent) json(res, 500, { error: 'checklist_read_failed', detail: message });
        }
        return true;
      }
      const scopeRoute = /^\/api\/verify\/jobs\/([^/]+)\/scopes(?:\/([^/]+))?$/u.exec(path);
      if (scopeRoute !== null) {
        const named = scopeRoute[2] !== undefined;
        const allowed = named ? 'PUT' : 'GET';
        if (req.method !== allowed) {
          req.resume();
          json(res, 405, { error: 'method_not_allowed', allowed: [allowed] });
          return true;
        }
        let jobId: string;
        let scope: string | null;
        try {
          jobId = decodeURIComponent(scopeRoute[1] ?? '');
          scope = named ? decodeURIComponent(scopeRoute[2] ?? '') : null;
        } catch {
          req.resume();
          json(res, 400, { error: 'bad_request', detail: 'the job id or scope name in the path is not valid percent-encoding' });
          return true;
        }
        if (scope === null) {
          try {
            handleListScopes(req, res, jobId);
          } catch (error) {
            const message = String(error instanceof Error ? error.message : error);
            log('error', 'verify scope list failed', { path, error: message });
            json(res, 500, { error: 'scope_list_failed', detail: message });
          }
          return true;
        }
        const startedAt = Date.now();
        handleDeclareScope(req, res, jobId, scope)
          .catch((error: unknown) => {
            const message = String(error instanceof Error ? error.message : error);
            log('error', 'verify scope handler failed', { path, error: message });
            // The caller's own mistakes are answered inside the handler;
            // anything reaching here is the service's own failure.
            if (!res.headersSent) json(res, 500, { error: 'scope_declare_failed', detail: message });
            else if (!res.writableEnded) res.end();
          })
          .finally(() => {
            log('info', 'verify scope request', { path, status: res.statusCode, duration_ms: Date.now() - startedAt });
          });
        return true;
      }
      if (path === '/api/verify/status') {
        if (req.method !== 'GET') {
          req.resume();
          json(res, 405, { error: 'method_not_allowed', allowed: ['GET'] });
          return true;
        }
        handleStatus(req, res, new URL(req.url ?? '/api/verify/status', 'http://localhost'));
        return true;
      }
      if (path === '/api/verify/cancel') {
        if (req.method !== 'POST') {
          req.resume();
          json(res, 405, { error: 'method_not_allowed', allowed: ['POST'] });
          return true;
        }
        const startedAt = Date.now();
        handleCancel(req, res)
          .catch((error: unknown) => {
            const message = String(error instanceof Error ? error.message : error);
            log('error', 'verify cancel handler failed', { path, error: message });
            // Body errors are answered inside the handler; anything reaching
            // here is the service's own failure, never the caller's.
            if (!res.headersSent) json(res, 500, { error: 'cancel_failed', detail: message });
            else if (!res.writableEnded) res.end();
          })
          .finally(() => {
            log('info', 'verify cancel', { path, status: res.statusCode, duration_ms: Date.now() - startedAt });
          });
        return true;
      }
      if (path !== '/api/verify') return false;
      if (req.method !== 'POST') {
        req.resume();
        json(res, 405, { error: 'method_not_allowed', allowed: ['POST'] });
        return true;
      }
      const startedAt = Date.now();
      handleVerify(req, res)
        .catch((error: unknown) => {
          const message = String(error instanceof Error ? error.message : error);
          log('error', 'verify api handler failed', { path, error: message });
          if (!res.headersSent) json(res, 400, { error: 'bad_request', detail: message });
          else if (!res.writableEnded) res.end();
        })
        .finally(() => {
          log('info', 'verify request', {
            path,
            status: res.statusCode,
            duration_ms: Date.now() - startedAt,
          });
        });
      return true;
    },

    async dispose(): Promise<void> {
      // Stop every response heartbeat BEFORE awaiting the scheduler: a
      // back-pressured sink can leave a response's run unsettled, so its
      // terminal/close/finally cleanup may not have run yet. Producer
      // outcomes, scheduler concurrency and budgets are untouched here.
      for (const timer of [...responseHeartbeats]) {
        clearInterval(timer);
        responseHeartbeats.delete(timer);
      }
      await scheduler.dispose();
    },
  };
}
