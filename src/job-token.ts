import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { inspect } from 'node:util';
import { hashToken, tokenConfigured, tokenMatches } from './auth.js';
import type { LedgerApi } from './ledger/api.js';
import type { LogLevel } from './logger.js';
import type { LaneProvenance } from './worktrees/lane-provenance.js';

/**
 * Job tokens (#678): the credential a worker uses to commission and read back
 * tracked reviews of its own job, in place of the instance `[auth]` token.
 *
 * GC mints one per job and hands it, as {@link JOB_TOKEN_ENV}, to every
 * session it spawns in that job's own lane (both runtimes put it in the
 * environment of every process the session starts). A job token is accepted
 * on the worker-facing review routes only, and there only for its own job:
 *
 * - `POST /api/dispatch` with `deliverable: "review"` and `parent_job_id`
 *   naming the token's job;
 * - `GET /api/dispatch/jobs/<review job>/review-request` and
 *   `GET /api/dispatch/jobs/<review job>/blind-coverage` for a review whose
 *   parent is the token's job;
 * - `POST /api/jobs/<review job>/disposition` and
 *   `POST /api/dispatch/jobs/<review job>/blind-coverage/release` for a
 *   report the token's job commissioned;
 * - `GET /api/dispatch/jobs/<its job>/contract`,
 *   `POST /api/dispatch/jobs/<its job>/coverage-carry` and
 *   `POST /api/dispatch/jobs/<its job>/wait` (#704) and
 *   `GET /api/dispatch/jobs/<its job>/review-rounds` for the token's own job;
 * - `POST /api/jobs/<its job>/plan-conflict` (#693 phase 6): its own
 *   heist's report that its plan can't be built as written (checked by the
 *   plan routes, src/plans/server.ts).
 * - `POST /api/test-checklist/evidence` (#746): its own job's game test
 *   checklist evidence (job_id must name the token's job; checked by the
 *   verification route, src/verify/server.ts).
 * - `GET /api/test-checklist/jobs/<its job>` (#749 review): its own job's
 *   live game test checklist (checked by the same route file).
 * - `POST /api/jobs/<its job>/plan-pictures/<key>` and
 *   `POST /api/jobs/<its job>/plan-board` (#745): its own heist's board
 *   pictures and decision board for its plan (checked by the plan routes).
 *
 * Anywhere else it is refused with a named 403 and never falls through to
 * instance authority. It stops working once its job is terminal (merged,
 * done, binned).
 *
 * A token is an HMAC of its job id under a key drawn at random when the
 * service boots and kept only in memory: nothing per job is stored, the key
 * is not derived from the instance token, and the same job gets the same
 * token for every session of this boot (a re-briefed or fresh minion on the
 * lane included). A restart draws a new key, so every token minted before it
 * stops verifying and the next session on each lane carries a fresh one.
 *
 * Stated limit: a worker runs as the owner's OS user and could read the
 * instance token from the config file. A job token guards against mistakes,
 * such as a lane acting on another job's reviews, not against a hostile
 * worker.
 */

/** The variable a job lane's sessions carry their job token in. */
export const JOB_TOKEN_ENV = 'GRU_JOB_TOKEN';

const PREFIX = 'gcjob.';
/** `gcjob.<base64url job id>.<base64url HMAC-SHA256>`. */
const SHAPE = /^gcjob\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u;
const KEY_BYTES = 32;

/**
 * A minted job token. The secret is read only through {@link reveal}, by the
 * code that puts it in a session's environment; printing, logging or
 * serialising the object shows its job, never the secret.
 */
export class JobToken {
  readonly jobId: string;
  readonly #value: string;

  constructor(jobId: string, value: string) {
    this.jobId = jobId;
    this.#value = value;
  }

  /** The secret itself: for a session's environment only. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return `[job token of ${this.jobId}]`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** Mints and verifies job tokens for one service boot. */
export interface JobTokenAuthority {
  /** The token of `jobId` for this boot (the same on every call). */
  mint(jobId: string): JobToken;
  /** The job a presented token was minted for in this boot, or null for a
   * token that is malformed, forged, or minted before a restart. */
  jobOf(presented: string): string | null;
}

/** A fresh authority with a random key (one per service boot). The key
 * parameter is a seam for tests only. */
export function createJobTokenAuthority(key: Buffer = randomBytes(KEY_BYTES)): JobTokenAuthority {
  if (key.length < KEY_BYTES) throw new Error(`a job token key needs at least ${String(KEY_BYTES)} bytes`);
  const secret = Buffer.from(key);
  const mac = (jobId: string): Buffer =>
    createHmac('sha256', secret).update(`gru-command job token v1\0${jobId}`, 'utf8').digest();
  return {
    mint(jobId) {
      if (jobId.trim() === '') throw new Error('a job token needs a job id');
      return new JobToken(jobId, `${PREFIX}${Buffer.from(jobId, 'utf8').toString('base64url')}.${mac(jobId).toString('base64url')}`);
    },
    jobOf(presented) {
      const match = SHAPE.exec(presented);
      if (match === null) return null;
      const encoded = match[1]!;
      const jobId = Buffer.from(encoded, 'base64url').toString('utf8');
      // One spelling per job: a re-encoding that differs is not a token GC minted.
      if (jobId === '' || Buffer.from(jobId, 'utf8').toString('base64url') !== encoded) return null;
      const given = Buffer.from(match[2]!, 'base64url');
      // The same for the MAC: its last character carries two spare bits the
      // decoder ignores, and only the spelling GC minted is accepted.
      if (given.toString('base64url') !== match[2]) return null;
      const expected = mac(jobId);
      return given.length === expected.length && timingSafeEqual(given, expected) ? jobId : null;
    },
  };
}

/** Whether a presented bearer is shaped like a job token (valid or not). */
export function isJobTokenShaped(value: string): boolean {
  return value.startsWith(PREFIX);
}

/** The token of the job whose own lane a session is spawned in, or null: a
 * child-worker or review-round lane, a lane with no job, and the lane of a
 * commissioned review (a job with a parent, which commissions nothing)
 * carry none. */
export function jobTokenForLane(
  ledger: Pick<LedgerApi, 'getWorktree' | 'getJob'>,
  authority: JobTokenAuthority,
): (lane: LaneProvenance) => JobToken | null {
  return (lane) => {
    if (lane.jobId === null) return null;
    const row = ledger.getWorktree(lane.laneId);
    if (row === null || row.kind !== 'job' || row.jobId !== lane.jobId) return null;
    const job = ledger.getJob(lane.jobId);
    return job !== null && job.parentJobId === null ? authority.mint(lane.jobId) : null;
  };
}

/** The routes a job token may call, and whose job each one names. Its job
 * binding is checked by the route itself (see `src/dispatch/server.ts`). */
export type JobTokenRouteKind =
  | 'review-readback' | 'blind-coverage' | 'review-disposition' | 'blind-coverage-release' | 'contract' | 'coverage-carry'
  | 'review-wait' | 'review-rounds' | 'plan-conflict' | 'plan-picture' | 'plan-board' | 'test-checklist';
export type JobTokenRoute =
  | { readonly kind: 'review-dispatch' }
  | { readonly kind: 'checklist-evidence' }
  | { readonly kind: JobTokenRouteKind; readonly jobId: string };

const JOB_ROUTES: readonly { readonly method: string; readonly pattern: RegExp; readonly kind: JobTokenRouteKind }[] = [
  { method: 'GET', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/review-request$/u, kind: 'review-readback' },
  { method: 'GET', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/blind-coverage$/u, kind: 'blind-coverage' },
  { method: 'POST', pattern: /^\/api\/jobs\/([^/]+)\/disposition$/u, kind: 'review-disposition' },
  { method: 'POST', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/blind-coverage\/release$/u, kind: 'blind-coverage-release' },
  { method: 'GET', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/contract$/u, kind: 'contract' },
  { method: 'POST', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/coverage-carry$/u, kind: 'coverage-carry' },
  { method: 'POST', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/wait$/u, kind: 'review-wait' },
  { method: 'GET', pattern: /^\/api\/dispatch\/jobs\/([^/]+)\/review-rounds$/u, kind: 'review-rounds' },
  { method: 'POST', pattern: /^\/api\/jobs\/([^/]+)\/plan-conflict$/u, kind: 'plan-conflict' },
  { method: 'POST', pattern: /^\/api\/jobs\/([^/]+)\/plan-pictures\/([^/]+)$/u, kind: 'plan-picture' },
  { method: 'POST', pattern: /^\/api\/jobs\/([^/]+)\/plan-board$/u, kind: 'plan-board' },
  { method: 'GET', pattern: /^\/api\/test-checklist\/jobs\/([^/]+)$/u, kind: 'test-checklist' },
];

export function jobTokenRoute(method: string | undefined, path: string): JobTokenRoute | null {
  if (method === 'POST' && path === '/api/dispatch') return { kind: 'review-dispatch' };
  if (method === 'POST' && path === '/api/test-checklist/evidence') return { kind: 'checklist-evidence' };
  for (const route of JOB_ROUTES) {
    const match = method === route.method ? route.pattern.exec(path) : null;
    if (match === null) continue;
    try {
      return { kind: route.kind, jobId: decodeURIComponent(match[1]!) };
    } catch {
      return null;
    }
  }
  return null;
}

/** The answer to a job token on a route it may not call. */
export const JOB_TOKEN_ROUTE_REFUSED = {
  error: 'job_token_route_refused',
  detail: 'A job token authorizes only its own job\'s reviews and its plan report: POST /api/dispatch (deliverable "review", parent_job_id its job); ' +
    'GET /api/dispatch/jobs/<review job>/review-request and /blind-coverage; POST /api/jobs/<review job>/disposition and ' +
    '/api/dispatch/jobs/<review job>/blind-coverage/release; GET /api/dispatch/jobs/<its job>/contract, POST ' +
    '/api/dispatch/jobs/<its job>/coverage-carry and /wait, GET /api/dispatch/jobs/<its job>/review-rounds, ' +
    'POST /api/jobs/<its job>/plan-conflict, POST /api/test-checklist/evidence, GET /api/test-checklist/jobs/<its job>, POST /api/jobs/<its job>/plan-pictures/<key> and POST /api/jobs/<its job>/plan-board. ' +
    'Every other route takes the instance [auth] token.',
} as const;

/** The bearer a request presents, or null. */
export function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer (.+)$/u.exec(header.trim()) : null;
  return match === null ? null : match[1] ?? null;
}

/**
 * The service-wide gate, run before any route handler: a request whose bearer
 * is shaped like a job token and is not the instance token is refused `403
 * job_token_route_refused` unless it calls one of the job-token routes, which
 * then check its job. Returns true when it answered the request.
 */
export function jobTokenRouteGate(options: {
  readonly instanceToken: string;
  readonly log: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}): (req: IncomingMessage, res: ServerResponse, path: string) => boolean {
  const configured = tokenConfigured(options.instanceToken);
  const instanceHash = hashToken(options.instanceToken);
  return (req, res, path) => {
    const bearer = bearerOf(req);
    if (bearer === null || !isJobTokenShaped(bearer)) return false;
    if (configured && tokenMatches(bearer, instanceHash)) return false;
    if (jobTokenRoute(req.method, path) !== null) return false;
    req.resume();
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(JOB_TOKEN_ROUTE_REFUSED));
    options.log('warn', 'job token refused off its routes', { method: req.method, path, status: 403 });
    return true;
  };
}
