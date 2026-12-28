import { MailboxConflictError } from '../ledger/mailbox.js';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import { ROLES, type GruCommandConfig } from '../config.js';
import type { LogLevel } from '../logger.js';
import type { EventBus } from '../events/bus.js';
import { LedgerApi, RecordNotFound, AdminCloseoutRefusal, MachineDispositionRefusedError, NotificationDecisionRefusal, producerResolvedBy, type DecisionActor, type DecisionKind, type NotificationRecord } from '../ledger/api.js';
import { isDecisionActor, isDecisionKind } from '../ledger/decision-memory.js';
import { DecisionNoteError, parseDecisionNote, parseDecisionOptions, parseNotificationDecision, serializeNotificationDecision } from '../ledger/notification-decision.js';
import { isJobStatus, isRoundStatus, isRoundVerdict } from '../ledger/states.js';
import { isAgentState } from '../runtime/types.js';
import type { NotificationCenter } from '../notifications/center.js';
import { assertOwnerFacingText } from '../notifications/owner-language.js';
import { hasForbiddenControlChars, withdrawalVerdict } from '../notifications/withdrawal.js';
import type { TranscriptService } from '../transcripts/service.js';
import { BOARD_WS_PATH, parseBoardClientFrame, type BoardServerFrame } from './frames.js';
import type { BoardEngine } from './engine.js';
import { OwnerMergeFailed, OwnerMergeRefusal, type OwnerMergeResult } from '../dispatch/owner-merge.js';
import { AutoMergeUndoFailed, AutoMergeUndoRefusal, type AutoMergeUndoResult } from '../dispatch/auto-merge.js';
import { GhApiError } from '../dispatch/github-poll.js';
import type { NotificationDispositionAction } from '../supervision/supervisor.js';
import { recordChecklistOwnerDone, recordChecklistWaiver } from '../game/checklist-actions.js';
import { isGameRepo } from '../game-dev.js';
import { GameChecklistError } from '../game/checklist.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

class BoardUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`board unavailable: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'BoardUnavailableError';
  }
}

/** Source rejection is a service failure, never a clean empty projection or bad client input. */
function readEvidence<T>(read: () => T): T {
  try { return read(); } catch (error) { throw new BoardUnavailableError(error); }
}

/**
 * Board server (EPICS E6 stories 2–4 surface): the HTTP API of record's
 * read/write endpoints + the board WebSocket push. Auth mirrors the chat
 * surface — same token, constant-time compare, empty token = locked door.
 *
 * The write endpoints are the thin validated record API E8's dispatch flow
 * builds on; the board UI itself is read-only (no authorship in E6).
 */

export interface BoardServerOptions {
  readonly config: GruCommandConfig;
  /** The service's one game-repository lookup (gameRepoLookup); left out,
   * the config's `[game_dev] repos` alone decide. The owner's checklist
   * tick and waiver routes refuse a job outside a game repository. */
  readonly isGameRepo?: (repo: string) => boolean;
  readonly engine: BoardEngine;
  readonly ledger: LedgerApi;
  readonly transcripts: TranscriptService;
  readonly bus: EventBus;
  /** E7: the notification write path (shown receipts + acks). */
  readonly notifications: NotificationCenter;
  /** E7: fired after a successful ack (feed/notice receipts). */
  readonly onNotificationAck?: (id: string) => void;
  /** E7 (owner release 2026-10-11): the GUARDED machine re-arm control,
   * consulted BEFORE any disposition is recorded. The supervisor returns a
   * typed outcome; a refusal (or a throw) leaves the alert and its
   * retryable recovery debt intact instead of consuming the only control,
   * and `rearmed: false` honestly reports that no stopped lane matched.
   * `action` names an OPTIONAL disposition action (#561): the only one is
   * `close-stop`, which closes a jobless stopped breaker's alert instead of
   * forcing a re-arm's restart. */
  readonly onNotificationDisposition?: (
    id: string,
    detail: string,
    action?: NotificationDispositionAction,
  ) => { readonly ok: boolean; readonly rearmed?: boolean; readonly superseded?: boolean; readonly closed?: boolean; readonly reason?: string } | void;
  readonly log?: Log;
  /** First-frame-must-be-auth deadline (chat parity: 5 s). */
  readonly authDeadlineMs?: number;
  /** Upgrade paths owned by SIBLING ws surfaces (the chat /ws) — the board
   * handler is the last-attached upgrade terminator for everything else. */
  readonly siblingUpgradePaths?: readonly string[];
  /** Coalesce rapid event bursts into one snapshot push (ms). */
  readonly pushDebounceMs?: number;
  /** Transport heartbeat interval (chat parity: 30 s, 0 disables) —
   * half-open connections are terminated after two missed pongs. */
  readonly heartbeatMs?: number;
  /** Canceled-request closeout (#523): consulted for `{"status":"binned"}`
   * before the plain status write. A non-null result is written as the
   * JSON response; `null` falls through to `ledger.setJobStatus`. */
  /** Undo of a merge GC made (#712): opens GitHub's revert pull request for
   * the owner to merge, and stops GC merging by itself in that repository. */
  readonly undoAutoMerge?: (notificationId: string) => Promise<AutoMergeUndoResult>;
  /** MERGE on a FOR YOU ready row: merges the job's GitHub pull request at
   * exactly `sha`, the head the row showed. */
  readonly mergeOwnerPr?: (jobId: string, sha: string) => Promise<OwnerMergeResult>;
  readonly binningCloseout?: (jobId: string, body: Record<string, unknown>) => { readonly status: number; readonly body: unknown } | null;
}

export interface BoardServer {
  /** HTTP claim hook: true when the request was handled (service skips
   * static/404 for it). Runs after /health, before static — main wires it
   * into createService's requestHook. */
  requestHook(req: IncomingMessage, res: import('node:http').ServerResponse, path: string): boolean;
  attach(httpServer: HttpServer): void;
  dispose(): Promise<void>;
}

interface Client {
  readonly socket: WebSocket;
  authed: boolean;
  authDeadline: ReturnType<typeof setTimeout> | null;
  pongMisses: number;
}

/** A thrown value's text for a reason or detail: never blank, never a second
 * throw. With `messageOnly`, an Error is named by its message (no name
 * prefix) — read inside the same guard. */
function failureText(error: unknown, messageOnly = false): string {
  try {
    const text = messageOnly && error instanceof Error ? String(error.message) : String(error);
    return text.trim() === '' ? 'an error with no text' : text;
  } catch {
    return 'an error that cannot be printed';
  }
}

function json(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function send(socket: WebSocket, frame: BoardServerFrame): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

export function createBoardServer(options: BoardServerOptions): BoardServer {
  const log = options.log ?? (() => {});
  const authDeadlineMs = options.authDeadlineMs ?? 5_000;
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const engine = options.engine;
  const ledger = options.ledger;
  const transcripts = options.transcripts;
  const notifications = options.notifications;
  const onNotificationAck = options.onNotificationAck ?? (() => {});
  // The owner's checklist tick and waiver are for a game repository's job,
  // through the service's one lookup (gameRepoLookup); an unknown job
  // refuses later, as before, when its checklist is read.
  const gameRepo = options.isGameRepo ?? ((repo: string): boolean => isGameRepo(options.config, repo));
  const checklistGameJob = (jobId: string): void => {
    const job = ledger.getJob(jobId);
    if (job !== null && !gameRepo(job.repo)) {
      throw new GameChecklistError(
        'not_game_repo',
        `job "${jobId}" is in repository "${job.repo}", which is not a game repository (game_dev.repos, or a plan marked a game); owner checks are for game repositories only`,
        409,
      );
    }
  };
  const onNotificationDisposition = options.onNotificationDisposition ?? (() => {});
  const siblings = new Set(options.siblingUpgradePaths ?? []);

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const clients = new Set<Client>();
  let disposed = false;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let attached: {
    readonly server: HttpServer;
    readonly handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  } | null = null;

  // ------------------------------------------------------------------
  // Auth (chat parity)
  // ------------------------------------------------------------------

  function bearerToken(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer (.+)$/.exec(header.trim());
    return match === null ? null : match[1] ?? null;
  }

  /** 401 on bad token; 503 when no token is configured at all. */
  function authed(req: IncomingMessage, res: import('node:http').ServerResponse): boolean {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return false;
    }
    const token = bearerToken(req);
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------------
  // HTTP API
  // ------------------------------------------------------------------

  const MAX_WRITE_BYTES = 200_000;

  function readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        seen += chunk.length;
        if (seen > MAX_WRITE_BYTES) {
          rejected = true;
          rejectBody(new Error('payload too large'));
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
          resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
        } catch (error) {
          rejectBody(new Error(`invalid JSON body: ${String(error)}`));
        }
      });
      req.on('error', (error: Error) => {
        if (!rejected) rejectBody(error);
      });
    });
  }

  function strField(body: Record<string, unknown>, field: string): string {
    const value = body[field];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`field "${field}" must be a non-empty string`);
    }
    return value;
  }

  function optStrField(body: Record<string, unknown>, field: string): string | undefined {
    if (!(field in body)) return undefined;
    const value = body[field];
    // Present-but-wrong-typed input is NEVER silently dropped — the caller
    // asked for something and must learn it did not land.
    if (typeof value !== 'string') throw new Error(`field "${field}" must be a string`);
    return value === '' ? undefined : value;
  }

  /** Optional-string variant for decision fields, where an empty string
   * is NOT "omitted": `basis_fingerprint: ""` would silently broaden a
   * hold to any-basis and `recheck_at: ""` would silently remove the
   * scheduled re-look. Present-but-empty is a loud 400, never a coercion
   * (deliberately NOT built on optStrField, which maps '' → undefined). */
  function decisionOptStrField(body: Record<string, unknown>, field: string): string | undefined {
    if (!(field in body)) return undefined;
    const value = body[field];
    if (typeof value !== 'string') throw new Error(`field "${field}" must be a string`);
    if (value === '') throw new Error(`field "${field}" must not be empty when present`);
    return value;
  }

  function handleApi(
    req: IncomingMessage,
    res: import('node:http').ServerResponse,
    path: string,
  ): boolean {
    if (!path.startsWith('/api/')) return false;
    req.resume(); // the hook claims the stream; body readers drain it
    const startedAt = Date.now();
    void (async () => {
      try {
        // --- reads -----------------------------------------------------
        if (req.method === 'GET' && path === '/api/board') {
          if (!authed(req, res)) return;
          json(res, 200, readEvidence(() => engine.snapshot()));
          return;
        }
        if (req.method === 'GET' && path === '/api/notifications/receipts') {
          if (!authed(req, res)) return;
          // Paged closed-receipt history (owner decision D3): the snapshot
          // keeps only the newest window; this route serves older receipts
          // on demand, newest-first, with a raw-row offset cursor.
          const url = new URL(req.url ?? '/', 'http://localhost');
          const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
          const limitRaw = Number(url.searchParams.get('limit') ?? '30');
          const offset = Number.isSafeInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
          const limit = Math.min(
            Math.max(Number.isSafeInteger(limitRaw) && limitRaw > 0 ? limitRaw : 30, 1),
            100,
          );
          const receipts: NotificationRecord[] = [];
          let consumed = offset;
          for (;;) {
            const page = ledger.listNotifications({
              unackedOnly: true,
              routing: 'action-required',
              limit: 100,
              offset: consumed,
            });
            let examined = 0;
            for (const row of page) {
              examined += 1;
              if (!engine.isClosedReceipt(row.agentId)) continue;
              receipts.push(row);
              if (receipts.length >= limit) break;
            }
            // Resume AFTER the last examined raw row: a page cut by the
            // limit must not skip the rows that follow it.
            consumed += examined;
            if (receipts.length >= limit || page.length < 100) break;
          }
          json(res, 200, {
            receipts,
            nextOffset: consumed,
            hasMore: receipts.length >= limit,
          });
          return;
        }
        if (req.method === 'GET' && path === '/api/decisions') {
          if (!authed(req, res)) return;
          // Decision memory listing (issue #218): `subject=` narrows to one
          // key, `active=1` keeps the not-cleared covering candidates.
          const url = new URL(req.url ?? '/', 'http://localhost');
          const subject = url.searchParams.get('subject');
          const activeOnly = url.searchParams.get('active') === '1';
          json(
            res,
            200,
            {
              decisions: ledger.listDecisions({
                ...(subject !== null && subject !== '' ? { subject } : {}),
                activeOnly,
              }),
            },
          );
          return;
        }
        if (req.method === 'GET' && path === '/api/transcripts') {
          if (!authed(req, res)) return;
          json(res, 200, { transcripts: transcripts.list() });
          return;
        }
        if (req.method === 'GET' && path === '/api/transcripts/file') {
          if (!authed(req, res)) return;
          const url = new URL(req.url ?? '/', 'http://localhost');
          const file = url.searchParams.get('file') ?? '';
          const q = url.searchParams.get('q');
          if (q !== null && q !== '') {
            json(res, 200, transcripts.search(file, q));
            return;
          }
          const beforeRaw = url.searchParams.get('before');
          const limitRaw = url.searchParams.get('limit');
          // Strict integer params: '' or '1.5' or '-2' are REJECTED, never
          // coerced (Number('') === 0 would silently page nothing).
          const before =
            beforeRaw === null ? undefined : /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : NaN;
          const limit =
            limitRaw === null ? undefined : /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
          if (before !== undefined && !Number.isInteger(before)) {
            json(res, 400, { error: 'bad_request', detail: 'before must be a non-negative integer' });
            return;
          }
          if (limit !== undefined && !Number.isInteger(limit)) {
            json(res, 400, { error: 'bad_request', detail: 'limit must be a positive integer' });
            return;
          }
          json(
            res,
            200,
            transcripts.page(file, {
              ...(before !== undefined ? { before } : {}),
              ...(limit !== undefined ? { limit } : {}),
            }),
          );
          return;
        }

        // --- writes (the thin record API; authorship UI is E8) ----------
        // Issue #746: an owner waiver for one owner-only game test check.
        // The bearer gate is the owner surface; the record never reads as a
        // pass and refuses every non-owner item by name.
        if (req.method === 'POST' && path === '/api/test-checklist/waiver') {
          if (!authed(req, res)) return;
          const parsedBody = await readBody(req);
          if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
            json(res, 400, { error: 'bad_request', detail: 'the waiver body must be a JSON object with job_id, item_id and reason' });
            return;
          }
          const body = parsedBody as Record<string, unknown>;
          const allowed = ['job_id', 'item_id', 'reason'];
          const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
          if (unknown.length > 0) {
            json(res, 400, {
              error: 'bad_request',
              detail: `unknown field(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}: the body is {"job_id": "…", "item_id": "…", "reason": "…"}`,
            });
            return;
          }
          const required = (field: string): string => {
            const value = body[field];
            if (typeof value !== 'string' || value.trim() === '') {
              throw new GameChecklistError('bad_request', `${field} must be a non-empty string`, 400);
            }
            return value.trim();
          };
          try {
            checklistGameJob(required('job_id'));
            const result = recordChecklistWaiver({
              ledger,
              jobId: required('job_id'),
              itemId: required('item_id'),
              reason: required('reason'),
            });
            json(res, 201, { recorded: true, ...result.payload });
          } catch (error) {
            if (error instanceof GameChecklistError) {
              json(res, error.status, { error: error.code, detail: error.message });
              return;
            }
            throw error;
          }
          return;
        }
        // #749 review (#6): the owner ticks an owner check done for the
        // reviewed commit; it releases an automatic merge held on it.
        if (req.method === 'POST' && path === '/api/test-checklist/done') {
          if (!authed(req, res)) return;
          const parsedBody = await readBody(req);
          if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
            json(res, 400, { error: 'bad_request', detail: 'the body must be a JSON object with job_id and item_id' });
            return;
          }
          const body = parsedBody as Record<string, unknown>;
          const unknown = Object.keys(body).filter((key) => key !== 'job_id' && key !== 'item_id');
          const jobId = typeof body['job_id'] === 'string' ? body['job_id'].trim() : '';
          const itemId = typeof body['item_id'] === 'string' ? body['item_id'].trim() : '';
          if (unknown.length > 0 || jobId === '' || itemId === '') {
            json(res, 400, { error: 'bad_request', detail: 'the body is {"job_id": "…", "item_id": "…"}' });
            return;
          }
          try {
            checklistGameJob(jobId);
            const result = recordChecklistOwnerDone({ ledger, jobId, itemId });
            json(res, 201, { recorded: true, ...result.payload });
          } catch (error) {
            if (error instanceof GameChecklistError) {
              json(res, error.status, { error: error.code, detail: error.message });
              return;
            }
            throw error;
          }
          return;
        }
        if (req.method === 'GET' && path === '/api/mailbox') {
          if (!authed(req, res)) return;
          const query = new URL(req.url ?? path, 'http://localhost').searchParams;
          // Separate strict source rejection from the page's client-input validation.
          readEvidence(() => engine.mailbox.snapshot());
          const limit = query.get('limit');
          json(res, 200, engine.mailbox.page(query.get('cursor') ?? '', limit === null ? 50 : Number(limit)));
          return;
        }
        if (req.method === 'POST' && path.startsWith('/api/mailbox/') && path.endsWith('/disposition')) {
          if (!authed(req, res)) return;
          const id = decodeURIComponent(path.slice('/api/mailbox/'.length, -'/disposition'.length));
          const body = await readBody(req);
          readEvidence(() => engine.mailbox.snapshot());
          json(res, 200, engine.mailbox.disposition(id, body));
          return;
        }
        // Decision memory writes (issue #218): record a hold/disposition,
        // or clear one. Same bearer gate as every other write; `by` is
        // stored as supplied — a CLAIM, never identity proof (#99).
        if (req.method === 'POST' && path === '/api/decisions') {
          if (!authed(req, res)) return;
          const body = (await readBody(req)) as Record<string, unknown>;
          const decision = strField(body, 'decision');
          const by = strField(body, 'by');
          if (!isDecisionKind(decision)) {
            json(res, 400, { error: 'bad_request', detail: `unknown decision "${decision}"` });
            return;
          }
          if (!isDecisionActor(by)) {
            json(res, 400, { error: 'bad_request', detail: `unknown actor "${by}"` });
            return;
          }
          const covers = body['covers'];
          if (!Array.isArray(covers)) {
            json(res, 400, { error: 'bad_request', detail: 'field "covers" must be an array of signal kinds' });
            return;
          }
          const record = ledger.recordDecision({
            subject: strField(body, 'subject'),
            decision: decision as DecisionKind,
            covers: covers as readonly string[],
            ...(decisionOptStrField(body, 'basis_fingerprint') !== undefined
              ? { basisFingerprint: decisionOptStrField(body, 'basis_fingerprint') }
              : {}),
            reason: strField(body, 'reason'),
            by: by as DecisionActor,
            ...(decisionOptStrField(body, 'client_key') !== undefined
              ? { clientKey: decisionOptStrField(body, 'client_key') }
              : {}),
            ...(decisionOptStrField(body, 'recheck_at') !== undefined
              ? { recheckAt: decisionOptStrField(body, 'recheck_at') }
              : {}),
          });
          json(res, 201, record);
          return;
        }
        if (req.method === 'POST' && path.startsWith('/api/decisions/') && path.endsWith('/clear')) {
          if (!authed(req, res)) return;
          const id = decodeURIComponent(path.slice('/api/decisions/'.length, -'/clear'.length));
          const body = (await readBody(req)) as Record<string, unknown>;
          const by = strField(body, 'by');
          if (!isDecisionActor(by)) {
            json(res, 400, { error: 'bad_request', detail: `unknown actor "${by}"` });
            return;
          }
          json(res, 200, ledger.clearDecision({ id, by: by as DecisionActor, reason: strField(body, 'reason') }));
          return;
        }
        if (req.method === 'POST' && (path === '/api/jobs' || path === '/api/rounds' || path === '/api/agents' || path === '/api/agents/state' || path === '/api/lenses/bind' || path === '/api/lenses/outcome')) {
          if (!authed(req, res)) return;
          const body = (await readBody(req)) as Record<string, unknown>;
          if (path === '/api/jobs') {
            const job = ledger.addJob({
              id: strField(body, 'id'),
              repo: strField(body, 'repo'),
              title: strField(body, 'title'),
              ...(optStrField(body, 'baseBranch') !== undefined
                ? { baseBranch: optStrField(body, 'baseBranch') ?? null }
                : {}),
            });
            json(res, 201, job);
            return;
          }
          if (path === '/api/rounds') {
            const lensesRaw = body['lenses'];
            if (
              lensesRaw !== undefined &&
              (!Array.isArray(lensesRaw) ||
                lensesRaw.length === 0 ||
                !lensesRaw.every((l) => typeof l === 'string' && l !== ''))
            ) {
              json(res, 400, { error: 'bad_request', detail: 'lenses must be a non-empty array of non-empty strings' });
              return;
            }
            const round = ledger.addRound({
              jobId: strField(body, 'jobId'),
              ...(Array.isArray(lensesRaw) ? { lenses: lensesRaw as string[] } : {}),
              ...(optStrField(body, 'targetRef') !== undefined
                ? { targetRef: optStrField(body, 'targetRef') ?? null }
                : {}),
            });
            json(res, 201, round);
            return;
          }
          if (path === '/api/agents') {
            const role = strField(body, 'role');
            if (!(ROLES as readonly string[]).includes(role)) {
              json(res, 400, { error: 'bad_request', detail: `unknown role "${role}" (valid: ${ROLES.join(', ')})` });
              return;
            }
            const agent = ledger.registerAgent({
              id: strField(body, 'id'),
              role: role as never,
              ...(optStrField(body, 'label') !== undefined ? { label: optStrField(body, 'label') ?? null } : {}),
              ...(optStrField(body, 'jobId') !== undefined ? { jobId: optStrField(body, 'jobId') ?? null } : {}),
              ...(optStrField(body, 'roundId') !== undefined ? { roundId: optStrField(body, 'roundId') ?? null } : {}),
              ...(optStrField(body, 'sessionFile') !== undefined ? { sessionFile: optStrField(body, 'sessionFile') ?? null } : {}),
            });
            json(res, 201, agent);
            return;
          }
          if (path === '/api/agents/state') {
            const state = strField(body, 'state');
            if (!isAgentState(state)) {
              json(res, 400, { error: 'bad_request', detail: `unknown agent state "${state}"` });
              return;
            }
            const agent = ledger.setAgentState(strField(body, 'id'), state as never);
            json(res, 200, agent);
            return;
          }
          if (path === '/api/lenses/bind') {
            const round = ledger.bindLens(strField(body, 'roundId'), strField(body, 'lens'), strField(body, 'agentId'));
            json(res, 200, round);
            return;
          }
          const state = strField(body, 'state');
          if (state !== 'done' && state !== 'error') {
            json(res, 400, { error: 'bad_request', detail: 'outcome state must be done or error (live derives from agent events)' });
            return;
          }
          const round = ledger.setLensOutcome(
            strField(body, 'roundId'),
            strField(body, 'lens'),
            state,
            optStrField(body, 'note'),
          );
          json(res, 200, round);
          return;
        }
        if (req.method === 'POST' && path.startsWith('/api/jobs/') && path.endsWith('/status')) {
          if (!authed(req, res)) return;
          const id = decodeURIComponent(path.slice('/api/jobs/'.length, -'/status'.length));
          const body = (await readBody(req)) as Record<string, unknown>;
          const status = strField(body, 'status');
          if (!isJobStatus(status)) {
            json(res, 400, { error: 'bad_request', detail: `unknown job status "${status}"` });
            return;
          }
          if (status === 'binned') {
            const closeout = options.binningCloseout?.(id, body) ?? null;
            if (closeout !== null) {
              json(res, closeout.status, closeout.body);
              return;
            }
          }
          ledger.setJobStatus(id, status);
          // The board's write API answers with the whole job record.
          json(res, 200, ledger.requireJobWithBriefing(id));
          return;
        }
        // Administrative closeout (owner ruling j-1115): the guarded path for
        // a parked PR-backed lane whose provider PR is recorded CLOSED
        // without merge. Refusals are typed 409s; malformed input stays 400
        // and the authenticated gate runs before any body work.
        if (req.method === 'POST' && path.startsWith('/api/jobs/') && path.endsWith('/closeout')) {
          if (!authed(req, res)) return;
          const id = decodeURIComponent(path.slice('/api/jobs/'.length, -'/closeout'.length));
          if (id === '') {
            json(res, 400, { error: 'bad_request', detail: 'job id path segment is required' });
            return;
          }
          const body = (await readBody(req)) as Record<string, unknown>;
          if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            throw new Error('request body must be a JSON object');
          }
          const expectedStatus = strField(body, 'expected_status');
          if (expectedStatus !== 'parked') {
            throw new Error(`expected_status must be "parked" (got "${expectedStatus}")`);
          }
          const expectedPrUrl = strField(body, 'expected_pr_url');
          const providerRaw = body['provider'];
          if (typeof providerRaw !== 'object' || providerRaw === null || Array.isArray(providerRaw)) {
            throw new Error('field "provider" must be an object');
          }
          const provider = providerRaw as Record<string, unknown>;
          const providerName = strField(provider, 'provider');
          if (providerName !== 'github') {
            throw new Error(`provider.provider must be "github" (got "${providerName}")`);
          }
          const providerState = strField(provider, 'state');
          if (providerState !== 'closed') {
            throw new Error(`provider.state must be "closed" (got "${providerState}")`);
          }
          if (provider['merged'] !== false) {
            throw new Error('field "provider.merged" must be exactly false');
          }
          const headSha = strField(provider, 'head_sha');
          // Present-but-empty is a loud 400, never silent omission (same
          // doctrine as decisionOptStrField).
          const closedAtRaw = provider['closed_at'];
          if (closedAtRaw !== undefined && (typeof closedAtRaw !== 'string' || closedAtRaw === '')) {
            throw new Error('field "provider.closed_at" must be a non-empty string when present');
          }
          const closedAt = typeof closedAtRaw === 'string' ? closedAtRaw : undefined;
          const reason = strField(body, 'reason');
          const closeout = ledger.adminCloseParkedJob({
            jobId: id,
            expectedStatus: 'parked',
            expectedPrUrl,
            provider: {
              provider: 'github',
              state: 'closed',
              merged: false,
              headSha,
              ...(closedAt !== undefined ? { closedAt } : {}),
            },
            reason,
          });
          // `job` is the whole record here too.
          json(res, 200, { ...closeout, job: ledger.requireJobWithBriefing(id) });
          return;
        }
        if (req.method === 'POST' && path.startsWith('/api/rounds/') && (path.endsWith('/status') || path.endsWith('/verdict'))) {
          if (!authed(req, res)) return;
          const suffix = path.endsWith('/status') ? '/status' : '/verdict';
          const id = decodeURIComponent(path.slice('/api/rounds/'.length, -suffix.length));
          const body = (await readBody(req)) as Record<string, unknown>;
          const value = strField(body, suffix === '/status' ? 'status' : 'verdict');
          if (suffix === '/status' && !isRoundStatus(value)) {
            json(res, 400, { error: 'bad_request', detail: `unknown round status "${value}"` });
            return;
          }
          if (suffix === '/verdict' && !isRoundVerdict(value)) {
            json(res, 400, { error: 'bad_request', detail: `unknown round verdict "${value}"` });
            return;
          }
          json(res, 200, suffix === '/status' ? ledger.setRoundStatus(id, value) : ledger.setRoundVerdict(id, value));
          return;
        }
        if (req.method === 'POST' && path === '/api/notifications/needs-owner') {
          if (!authed(req, res)) return;
          const body = (await readBody(req)) as Record<string, unknown>;
          const title = strField(body, 'title').trim();
          const detail = strField(body, 'detail').trim();
          if (title === '' || title.length > 500 || detail === '' || detail.length > 4_000) {
            throw new Error('owner escalation title (1-500) and detail (1-4000) must be non-blank');
          }
          // Owner escalation means a RESERVED decision (owner release
          // 2026-10-11): typed decision metadata is required and validated
          // here, so an operational chore can never be posted to FOR YOU as
          // a bare acknowledgement notice.
          const decision = parseNotificationDecision(body['decision']);
          // Retry identity (decision #100, 2026-10-12): an optional client-
          // supplied idempotency key names ONE escalation. The same key with
          // the same title/detail/decision returns the existing row (200, no
          // second FOR YOU item or bell); the same key with a changed request
          // is refused (409). Without a key every request is a distinct decision.
          const rawKey = body.idempotencyKey;
          if (rawKey !== undefined && (typeof rawKey !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(rawKey))) {
            throw new Error('idempotencyKey must be 1-128 chars of [A-Za-z0-9._:-]');
          }
          if (typeof rawKey === 'string') {
            const id = `owner-escalation:${rawKey}`;
            const existing = ledger.getNotification(id);
            if (existing !== null) {
              // A withdrawn card is a retraction, not an answer. Replaying
              // its idempotency key must never silently swallow a newer
              // question: the caller is told to re-post under a new key.
              if (existing.resolvedBy === 'producer-withdrawn') {
                json(res, 409, {
                  error: 'idempotency_conflict',
                  code: 'withdrawn',
                  detail: `idempotencyKey "${rawKey}": the earlier card was withdrawn; re-post with a new key to ask the owner again`,
                });
                return;
              }
              if (existing.title === title && existing.detail === detail && existing.decision === null) {
                // A row written before typed decisions were required (#395):
                // an identical replay upgrades it in place when it is still
                // open; a closed legacy row is a typed conflict.
                try {
                  // The shared bearer proves a paired caller, never an actor
                  // (decision #99): record exactly that.
                  const adopted = notifications.adoptLegacyDecision(id, decision, { credential: 'shared-bearer', declaredActor: null });
                  if (adopted === null) {
                    json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
                    return;
                  }
                  json(res, 200, adopted);
                } catch (error) {
                  if (!(error instanceof NotificationDecisionRefusal)) throw error;
                  json(res, 409, {
                    error: 'idempotency_conflict',
                    code: error.code,
                    detail: `idempotencyKey "${rawKey}": ${error.message}`,
                  });
                }
                return;
              }
              if (
                existing.title !== title ||
                existing.detail !== detail ||
                existing.decision === null ||
                serializeNotificationDecision(existing.decision) !== serializeNotificationDecision(decision)
              ) {
                json(res, 409, {
                  error: 'idempotency_conflict',
                  detail: `idempotencyKey "${rawKey}" already names a different escalation; use a new key for a new decision`,
                });
                return;
              }
              json(res, 200, existing);
              return;
            }
            json(res, 201, notifications.post({ id, kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title, detail, decision }));
            return;
          }
          const row = notifications.post({
            kind: 'gru.owner-escalation',
            routing: 'needs-owner',
            severity: 'error',
            title,
            detail,
            decision,
          });
          json(res, 201, row);
          return;
        }
        if (req.method === 'POST' && path === '/api/merge/owner') {
          if (!authed(req, res)) return;
          const body = (await readBody(req)) as Record<string, unknown>;
          const jobId = strField(body, 'jobId');
          const sha = strField(body, 'sha');
          if (options.mergeOwnerPr === undefined) {
            json(res, 503, { error: 'unavailable', detail: 'Merging from the board is not running in this process. Open the PR to merge it.' });
            return;
          }
          try {
            json(res, 200, await options.mergeOwnerPr(jobId, sha));
          } catch (error) {
            if (error instanceof OwnerMergeRefusal) {
              json(res, error.code === 'not_found' ? 404 : 409, { error: error.code, detail: error.message });
              return;
            }
            if (error instanceof OwnerMergeFailed) {
              json(res, 502, { error: 'github_failed', detail: error.message });
              return;
            }
            throw error;
          }
          return;
        }
        if (req.method === 'POST' && path === '/api/merge/undo') {
          // Undo of a merge GC made (#712): GitHub opens the revert pull
          // request, the owner merges it. The stop is recorded before
          // GitHub is asked, so a failure still stops GC in the repository.
          if (!authed(req, res)) return;
          const body = (await readBody(req)) as Record<string, unknown>;
          const id = strField(body, 'notificationId');
          if (options.undoAutoMerge === undefined) {
            json(res, 503, { error: 'unavailable', detail: 'automatic merging is not running in this process' });
            return;
          }
          try {
            json(res, 200, await options.undoAutoMerge(id));
          } catch (error) {
            if (error instanceof AutoMergeUndoRefusal) {
              json(res, error.code === 'not_found' ? 404 : 409, { error: error.code, detail: error.message });
              return;
            }
            // What the owner reads is true whether or not a revert exists
            // (#712 review L-e): the same words as the FOR YOU row.
            if (error instanceof AutoMergeUndoFailed) {
              json(res, 502, { error: 'github_failed', detail: `${error.title}. ${error.lines.join(' ')} GC stays stopped in this repository.` });
              return;
            }
            if (error instanceof GhApiError) {
              json(res, 502, { error: 'github_failed', detail: 'GC could not tell whether a revert exists: look on GitHub, or press Undo again. GC stays stopped in this repository.' });
              return;
            }
            throw error;
          }
          return;
        }
        if (req.method === 'POST' && path.startsWith('/api/notifications/') && (path.endsWith('/shown') || path.endsWith('/ack') || path.endsWith('/disposition') || path.endsWith('/decision-options') || path.endsWith('/decision') || path.endsWith('/withdraw'))) {
          if (!authed(req, res)) return;
          const suffix = path.endsWith('/shown')
            ? '/shown'
            : path.endsWith('/disposition')
              ? '/disposition'
              : path.endsWith('/decision-options')
                ? '/decision-options'
                : path.endsWith('/withdraw')
                  ? '/withdraw'
                  : path.endsWith('/decision')
                    ? '/decision'
                    : '/ack';
          const id = decodeURIComponent(path.slice('/api/notifications/'.length, -suffix.length));
          const body = (await readBody(req)) as Record<string, unknown>;
          if (suffix === '/decision') {
            // Owner decision submission: the displayed typed decision is
            // part of the request so a reused option id cannot make a stale
            // label record a different current choice. Recording never
            // resolves the row — follow-through stays separately evidenced.
            if (!Object.prototype.hasOwnProperty.call(body, 'expectedDecision')) {
              json(res, 400, {
                error: 'bad_request',
                detail: 'expectedDecision must echo the typed decision shown to the owner',
              });
              return;
            }
            const expectedDecision = parseNotificationDecision(body['expectedDecision']);
            const optionId = strField(body, 'optionId');
            // The owner's note (FOR YOU "Add context or ask"): optional;
            // blank is none, and a note GC would not store is refused by
            // name before anything is recorded.
            let note: string | null;
            try {
              note = parseDecisionNote(body['note']);
            } catch (error) {
              if (!(error instanceof DecisionNoteError)) throw error;
              json(res, 400, { error: 'bad_note', code: error.code, detail: error.message });
              return;
            }
            let row: NotificationRecord | null;
            try {
              row = notifications.decide(
                id,
                optionId,
                optStrField(body, 'by') ?? 'web',
                expectedDecision,
                note,
              );
            } catch (error) {
              // A card GC's own code carries out takes no note (note_not_taken).
              if (!(error instanceof DecisionNoteError)) throw error;
              json(res, 400, { error: 'bad_note', code: error.code, detail: error.message });
              return;
            }
            if (row === null) {
              json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
              return;
            }
            json(res, 200, row);
            return;
          }
          if (suffix === '/decision-options') {
            // Supported discussion bridge (owner release 2026-10-11): attach
            // agreed options to an existing discussion-only decision so the
            // owner's eventual choice records through the typed path. The
            // ledger refuses every other row shape (not_discussion,
            // decision_recorded, not_open, no_decision, not_owner_decision).
            // The attach path carries no mark of its own. A body that sends
            // one is refused, never silently ignored: the caller would
            // believe the card marks a choice it does not.
            if (Object.prototype.hasOwnProperty.call(body, 'recommendedOption')) {
              json(res, 400, {
                error: 'bad_request',
                detail:
                  'decision-options takes no recommendedOption: a mark stays only on an option attached unchanged — say which one you recommend in the chat',
              });
              return;
            }
            const options = parseDecisionOptions((body as Record<string, unknown>)['options']);
            const by = optStrField(body, 'by') ?? 'gru';
            try {
              const row = notifications.attachDecisionOptions(id, options, by);
              if (row === null) {
                json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
                return;
              }
              json(res, 200, row);
            } catch (error) {
              if (error instanceof NotificationDecisionRefusal) {
                json(res, 409, { error: error.code, code: error.code, detail: error.message });
                return;
              }
              throw error;
            }
            return;
          }
          if (suffix === '/withdraw') {
            // Gru takes back its own open, undecided escalation because the
            // question no longer needs an answer. Only `gru.owner-escalation`
            // is in this route's scope; every other kind keeps its producer's
            // own path. As on `/disposition`, the only actor a caller may
            // declare is "gru". It is a declaration, not proof: the board's
            // shared bearer proves a paired caller, never an actor, so `by`
            // goes on this route's log line, written once the card has passed
            // its checks, and never onto the durable withdrawal (which is the
            // same `producer-withdrawn` shape the existing proposals use).
            // The reason is owner-facing (the card's Result line), so it is
            // checked here before the row is closed.
            const by = strField(body, 'by').trim();
            const reason = strField(body, 'reason').trim();
            if (by === '' || reason === '') {
              json(res, 400, { error: 'bad_request', detail: 'withdrawal by and reason must be non-empty' });
              return;
            }
            if (by !== 'gru') {
              json(res, 400, { error: 'bad_request', detail: `by "${by}" cannot withdraw a Gru escalation; declare "gru"` });
              return;
            }
            if (reason.length > 4_000) {
              json(res, 400, { error: 'bad_request', detail: 'withdrawal reason is at most 4000 characters' });
              return;
            }
            const target = ledger.getNotification(id);
            if (target === null) {
              json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
              return;
            }
            const verdict = withdrawalVerdict(id, target);
            if (verdict.kind === 'refused') throw new NotificationDecisionRefusal(verdict.code, verdict.message);
            if (verdict.kind === 'replay') {
              log('info', 'notification withdrawal', { id, by, outcome: 'replayed' });
              json(res, 200, target);
              return;
            }
            if (hasForbiddenControlChars(reason)) {
              json(res, 400, {
                error: 'bad_request',
                detail: 'withdrawal reason must be one line of plain text: no tab or line break, no other control character, no line or paragraph separator, and no invisible formatting character such as a zero-width mark, soft hyphen or bidi control',
              });
              return;
            }
            assertOwnerFacingText('withdrawal reason', reason);
            const row = ledger.withdrawOwnerProposal(id, reason);
            if (row === null) {
              json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
              return;
            }
            // `withdrawOwnerProposal` returns an already-resolved row as-is.
            // If another writer closed it between the pre-check and the write,
            // answer the typed outcome instead of a silent 200.
            if (row.resolvedBy !== 'producer-withdrawn') {
              const after = ledger.getNotification(id);
              const recheck = after === null ? null : withdrawalVerdict(id, after);
              if (recheck !== null && recheck.kind === 'refused') {
                throw new NotificationDecisionRefusal(recheck.code, recheck.message);
              }
              throw new NotificationDecisionRefusal('not_open', `notification "${id}" was resolved before the withdrawal could be recorded`);
            }
            log('info', 'notification withdrawal', { id, by, outcome: 'withdrawn' });
            json(res, 200, row);
            return;
          }
          if (suffix === '/shown') {
            // Display receipt (the shown:true doctrine): one per surface,
            // idempotent server-side; the client sends each (id, surface)
            // once. A surface id is comma-free (shownBy packs a list).
            const surface = strField(body, 'surface');
            if (surface.includes(',')) {
              json(res, 400, { error: 'bad_request', detail: 'surface must not contain commas' });
              return;
            }
            const row = notifications.markShown(id, surface);
            if (row === null) {
              json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
              return;
            }
            json(res, 200, row);
            return;
          }
          if (suffix === '/disposition') {
            const detail = strField(body, 'detail');
            // The ledger refuses a blank disposition detail (after the
            // hook would already have run): validate it at the boundary so
            // a ledger-side refusal can never consume the guarded control.
            if (detail.trim() === '') {
              json(res, 400, { error: 'bad_request', detail: 'disposition detail must be non-empty' });
              return;
            }
            // The board has ONE shared bearer for owner and agent callers, so
            // the credential proves "a paired caller", not "Gru". A caller may
            // declare its actor; only 'gru' is a valid declaration for a
            // machine disposition, and the audit labels it caller-declared.
            const declaredActor = optStrField(body, 'actor') ?? null;
            if (declaredActor !== null && declaredActor !== 'gru') {
              json(res, 400, { error: 'bad_request', detail: `actor "${declaredActor}" cannot produce a Gru disposition; omit actor or declare "gru"` });
              return;
            }
            // A named disposition ACTION (#561). Present-but-empty is NEVER
            // "omitted": optStrField maps '' → undefined, which would
            // silently re-arm the stop the caller asked to close. The only
            // supported action is the jobless close.
            const closeStop = body['action'] === 'close-stop';
            if ('action' in body && !closeStop) {
              json(res, 400, {
                error: 'invalid_action',
                detail: body['action'] === ''
                  ? 'action must not be empty when present — the only action is "close-stop"'
                  : `action ${JSON.stringify(body['action'])} is not supported — the only action is "close-stop"`,
              });
              return;
            }
            const target = ledger.getNotification(id);
            const closer = target === null ? null : producerResolvedBy(target.kind);
            if (target !== null && closer !== null) {
              // Only its producer closes this alert (owner decision 2026-10-08).
              json(res, 409, {
                error: 'producer_resolved',
                detail: `${target.kind} closes itself on ${closer} — fix its cause and leave the alert open`,
              });
              return;
            }
            // A DECIDED owner decision resolves through the same route as
            // its follow-through record; an UNDECIDED owner row is refused
            // (resolution never silences an unanswered question).
            const ownerFollowThrough = target !== null && target.routing === 'needs-owner';
            // The #561 close action is action-required-only: it answers a
            // machine alert, while a needs-owner row records the owner
            // decision's follow-through and never consults the hook.
            if (closeStop && ownerFollowThrough) {
              json(res, 400, { error: 'invalid_action', detail: 'action "close-stop" applies to action-required machine alerts only — a needs-owner row records owner follow-through' });
              return;
            }
            // Machine attention: the re-arm is a GUARDED action, so the
            // supervisor's typed outcome is consulted BEFORE anything is
            // recorded. A refused or failed re-arm returns an honest
            // outcome and keeps the alert open with its retryable debt —
            // settlement is never reported before the control accepts it.
            let rearm: 'accepted' | 'not_applicable' | 'superseded' | 'closed' = 'not_applicable';
            // A disposition the ledger would refuse is refused BEFORE the
            // supervisor acts on it (#385), open or already resolved: never a
            // closed stop beside an alert left open.
            const refusal = !ownerFollowThrough && target !== null ? ledger.machineDispositionRefusal(id) : null;
            if (refusal !== null) {
              json(res, 409, { error: 'disposition_refused', code: 'disposition_refused', rearm, detail: refusal });
              return;
            }
            if (!ownerFollowThrough && target !== null && target.resolvedAt === null) {
              try {
                const outcome = onNotificationDisposition(id, detail, closeStop ? 'close-stop' : undefined);
                if (outcome !== undefined && outcome.ok === false) {
                  ledger.appendCustomEvent({
                    kind: 'notification.rearm-refused',
                    payload: { id, reason: outcome.reason ?? 'refused', ...(closeStop ? { action: 'close-stop' } : {}) },
                  });
                  json(res, 409, {
                    error: 'rearm_refused',
                    code: 'rearm_refused',
                    detail: outcome.reason ?? 'the guarded re-arm refused this disposition',
                  });
                  return;
                }
                // Truthful typed outcome: `rearmed: false` means no
                // stopped breaker matched this alert (pure record);
                // `superseded` means the stop closed WITHOUT a restart because
                // its captured turn was superseded (#385) — the lane needs a
                // fresh re-brief or directive to continue; `closed` means the
                // jobless stop was closed WITHOUT a restart by the named
                // close action (#561) — no completion, no cessation.
                if (outcome !== undefined) {
                  rearm = outcome.superseded === true ? 'superseded'
                    : outcome.closed === true ? 'closed'
                      : outcome.rearmed === false ? 'not_applicable' : 'accepted';
                }
              } catch (error) {
                // Bounded on code points, as the disposal reason is; recorded
                // best effort — a failed append never costs the typed answer.
                const message = [...failureText(error, true).slice(0, 1001)].slice(0, 500).join('');
                let recorded = true;
                try {
                  ledger.appendCustomEvent({
                    kind: 'notification.rearm-failed',
                    payload: { id, error: message },
                  });
                } catch (eventError) {
                  recorded = false;
                  try { log('error', 'rearm-failed event not recorded', { id, error: failureText(eventError) }); } catch { /* the answer still goes out */ }
                }
                json(res, 502, { error: 'rearm_failed', detail: recorded ? message : `${message} (and that could not be recorded in the ledger)` });
                return;
              }
            }
            // When the supervisor acted but nothing is resolved after all,
            // that is recorded (best effort: an append or log failure never
            // replaces the answer) and then said — never hidden.
            const acted = rearm;
            // True when nothing is left unrecorded: no action to record, or recorded.
            const recordActed = (outcome: 'refused' | 'removed' | 'failed', reason: string): boolean => {
              if (acted === 'not_applicable') return true;
              try {
                ledger.appendCustomEvent({ kind: 'notification.disposition-refused-after-rearm', payload: { id, rearm: acted, outcome, reason: [...reason.slice(0, 1001)].slice(0, 500).join('') } });
                return true;
              } catch (eventError) {
                try { log('error', 'refused-after-rearm event not recorded', { id, rearm: acted, error: String(eventError) }); } catch { /* the answer still goes out */ }
                return false;
              }
            };
            const actedNote = (recorded: boolean): string => (acted === 'not_applicable' ? ''
              : ` — the supervisor had already acted on it (rearm: ${acted})${recorded ? '' : ' (and that could not be recorded in the ledger)'}; the alert stays open: retriage or resolve it`);
            let row: NotificationRecord | null;
            try {
              row = ownerFollowThrough
                ? ledger.resolveOwnerDecision(id, detail, { credential: 'shared-bearer', declaredActor })
                : ledger.disposeMachineNotification(id, detail, { credential: 'shared-bearer', declaredActor });
            } catch (error) {
              // The disposal re-checks in its own transaction: a row that
              // changed since the check above is refused the same typed way.
              // If the supervisor had already acted on it (a retriage raced
              // the consult), that is said and recorded, never hidden: the
              // alert stays open for a person to retriage or resolve.
              if (!(error instanceof MachineDispositionRefusedError)) {
                // The supervisor already acted: the caller is told so, typed —
                // never a bare failure that hides the re-arm or closure.
                if (acted === 'not_applicable') throw error;
                const failure = failureText(error);
                const recorded = recordActed('failed', failure);
                json(res, 500, { error: 'disposition_failed', code: 'disposition_failed', rearm, detail: `${failure}${actedNote(recorded)}` });
                return;
              }
              const recorded = recordActed('refused', error.refusal);
              json(res, 409, { error: 'disposition_refused', code: 'disposition_refused', rearm, detail: `${error.refusal}${actedNote(recorded)}` });
              return;
            }
            if (row === null) {
              const recorded = recordActed('removed', `notification "${id}" not found`);
              json(res, 404, { error: 'not_found', rearm, detail: `notification "${id}" not found${actedNote(recorded)}` });
              return;
            }
            json(res, 200, { ...row, rearm });
            return;
          }
          const existing = ledger.getNotification(id);
          if (existing?.kind === 'lessons.proposal') {
            // A lesson proposal closes only through an owner decision — an
            // ack would hide it without writing or consuming anything.
            json(res, 409, {
              error: 'decision_required',
              detail: 'lesson proposals are decided with Accept or Reject (POST /api/lessons/proposal/:id/accept|reject)',
            });
            return;
          }
          if (existing?.routing === 'needs-owner' && existing.decision !== null) {
            // A typed owner decision is never ack-able: an ack would hide
            // the question without recording a choice (same doctrine as
            // lesson proposals; the ledger refuses this as a backstop).
            json(res, 409, {
              error: 'decision_required',
              detail: 'typed owner decisions are recorded with POST /api/notifications/:id/decision; an Ack cannot erase the question',
            });
            return;
          }
          const before = existing?.ackedAt ?? null;
          const row = notifications.ack(id, optStrField(body, 'by') ?? 'web');
          if (row === null) {
            json(res, 404, { error: 'not_found', detail: `notification "${id}" not found` });
            return;
          }
          // The hook fires on the FIRST ack (the state change) — a repeat
          // ack is an idempotent no-op for listeners too.
          if (before === null && row.ackedAt !== null) onNotificationAck(id);
          json(res, 200, row);
          return;
        }
        json(res, 404, { error: 'not_found', path });
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error);
        // Typed mapping: the ledger and transcript layers throw
        // RecordNotFound for missing entities; a missing/unreadable
        // transcript FILE is also a not-found. Everything else is a 400
        // except guarded refusals, which are typed 409s.
        if (error instanceof BoardUnavailableError) {
          log('error', 'board evidence unavailable', { method: req.method, path, error: message });
          json(res, 503, { error: 'board_unavailable', detail: message });
          return;
        }
        const refused = error instanceof AdminCloseoutRefusal;
        if (error instanceof MailboxConflictError) {
          json(res, 409, { error: 'mailbox_conflict', detail: message });
          return;
        }
        if (error instanceof NotificationDecisionRefusal) {
          json(res, error.code === 'unknown_option' ? 400 : 409, {
            error: 'decision_refused',
            code: error.code,
            detail: message,
          });
          return;
        }
        const notFound =
          !refused &&
          (error instanceof RecordNotFound ||
            (error instanceof Error && error.message.includes('transcript unreadable')));
        json(res, refused ? 409 : notFound ? 404 : 400, refused
          ? { error: 'closeout_refused', code: error.code, detail: message }
          : { error: notFound ? 'not_found' : 'bad_request', detail: message });
      }
    })().catch((error: unknown) => {
      log('error', 'board api handler failed', { error: String(error) });
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    });
    res.on('close', () => {
      log('info', 'board request', { method: req.method, path, status: res.statusCode, duration_ms: Date.now() - startedAt });
    });
    return true;
  }

  // ------------------------------------------------------------------
  // Board WS (snapshot push)
  // ------------------------------------------------------------------

  function pushSnapshot(): void {
    let snapshot: ReturnType<BoardEngine['snapshot']>;
    try {
      snapshot = readEvidence(() => engine.snapshot());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log('error', 'board evidence unavailable', { error: message });
      for (const client of clients) {
        if (!client.authed) continue;
        // Source failure is recoverable; a fatal frame would revoke valid web pairing.
        send(client.socket, { type: 'error', message, fatal: false });
        client.socket.close(1011, 'board unavailable');
      }
      return;
    }
    for (const client of clients) {
      if (client.authed) send(client.socket, { type: 'board', snapshot });
    }
  }

  function schedulePush(): void {
    if (pushTimer !== null) return; // coalesce bursts
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (!disposed) pushSnapshot();
    }, options.pushDebounceMs ?? 150);
  }

  const unsubscribeBus = options.bus.subscribe(schedulePush);

  const heartbeatMs = options.heartbeatMs ?? 30_000;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  if (heartbeatMs > 0) {
    heartbeat = setInterval(() => {
      for (const client of clients) {
        if (client.authed) {
          client.pongMisses += 1;
          if (client.pongMisses > 2) {
            // Two unanswered pings: half-open — terminate; the client's
            // reconnect machinery takes over.
            client.socket.terminate();
            continue;
          }
          try {
            client.socket.ping();
          } catch {
            client.socket.terminate();
            continue;
          }
          // Application-level keepalive (contract parity with the web
          // client): the browser cannot observe transport pings, so a
          // JSON ping is the client's liveness proof. A zombie socket
          // receives none and the client force-closes into reconnect.
          send(client.socket, { type: 'ping' });
        }
      }
      // Issue #171: supervision activity (a raw-idle agent opening a turn,
      // a control phase or a tool call) can change without any ledger
      // event, and ownership classification changes (hydration, runtime
      // transitions) have no ledger event either. The bus-driven push
      // would leave a connected board stale; refresh on the existing
      // heartbeat cadence so the derived status, quiet clock and
      // membership can never drift beyond one interval.
      if (clients.size > 0 && [...clients].some((client) => client.authed)) schedulePush();
    }, heartbeatMs);
    heartbeat.unref();
  }

  function onConnection(socket: WebSocket): void {
    const client: Client = { socket, authed: false, authDeadline: null, pongMisses: 0 };
    clients.add(client);
    client.authDeadline = setTimeout(() => {
      send(socket, { type: 'error', message: 'auth deadline exceeded', fatal: true });
      socket.close(1008, 'auth timeout');
    }, authDeadlineMs);
    socket.on('pong', () => {
      client.pongMisses = 0;
    });
    socket.on('message', (data: unknown) => {
      if (disposed || client.authed) return; // post-auth inbound is ignored (clients only listen)
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        if (client.authed) return; // board clients send nothing post-auth; ignore noise
        send(socket, { type: 'error', message: 'first frame must be auth', fatal: true });
        socket.close(1008, 'protocol');
        return;
      }
      const frame = parseBoardClientFrame(parsed);
      if (frame === null) {
        send(socket, { type: 'error', message: 'first frame must be auth', fatal: true });
        socket.close(1008, 'protocol');
        return;
      }
      if (!configured || !tokenMatches(frame.token, tokenHash)) {
        send(socket, { type: 'error', message: configured ? 'invalid token' : 'board not configured', fatal: true });
        socket.close(1008, 'unauthorized');
        return;
      }
      client.authed = true;
      if (client.authDeadline !== null) clearTimeout(client.authDeadline);
      client.authDeadline = null;
      send(socket, { type: 'auth_ok' });
      pushSnapshot(); // current state immediately on (re)connect
    });
    socket.on('close', () => {
      if (client.authDeadline !== null) clearTimeout(client.authDeadline);
      clients.delete(client);
    });
    socket.on('error', () => {
      clients.delete(client);
    });
  }

  wss.on('connection', onConnection);

  return {
    requestHook(req: IncomingMessage, res: import('node:http').ServerResponse, path: string): boolean {
      if (!path.startsWith('/api/')) return false;
      return handleApi(req, res, path);
    },

    attach(httpServer: HttpServer): void {
      const handler = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
        let path = '';
        try {
          path = new URL(request.url ?? '/', 'http://localhost').pathname;
        } catch {
          socket.destroy();
          return;
        }
        if (path === BOARD_WS_PATH) {
          wss.handleUpgrade(request, socket, head, (ws) => {
            wss.emit('connection', ws, request);
          });
          return;
        }
        if (!siblings.has(path)) {
          // Last-attached upgrade terminator: unclaimed paths die here so
          // nothing hangs. Sibling-owned paths (chat /ws) pass through.
          socket.destroy();
        }
      };
      httpServer.on('upgrade', handler);
      attached = { server: httpServer, handler };
    },

    async dispose(): Promise<void> {
      disposed = true;
      if (pushTimer !== null) clearTimeout(pushTimer);
      if (heartbeat !== null) clearInterval(heartbeat);
      unsubscribeBus();
      if (attached !== null) {
        attached.server.off('upgrade', attached.handler);
        attached = null;
      }
      for (const client of clients) {
        if (client.authDeadline !== null) clearTimeout(client.authDeadline);
        try {
          client.socket.close(1001, 'service shutting down');
        } catch {
          /* already gone */
        }
      }
      clients.clear();
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose());
      });
    },
  };
}
