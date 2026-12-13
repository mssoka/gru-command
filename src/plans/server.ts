import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import type { GruCommandConfig } from '../config.js';
import type { LedgerApi } from '../ledger/api.js';
import {
  assertPlanId,
  assertQuestionKey,
  parseBlueprintBody,
  parsePlanCreate,
  parsePlanQuestions,
  PlanError,
} from '../ledger/plans.js';
import type { LogLevel } from '../logger.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Plan room HTTP surface (#693, docs/PLAN-ROOM.md): the token-authed routes
 * the Plan room page and the planner both drive. The planner has no typed
 * tools on every runtime, so she writes the Blueprint and asks her questions
 * here, the way Gru reaches GC.
 *
 *   GET  /api/plans                              every plan, newest change first
 *   POST /api/plans                              start a plan {name, repo?}
 *   GET  /api/plans/:id                          plan + current Blueprint + questions
 *   POST /api/plans/:id/archive                  close a plan for good
 *   POST /api/plans/:id/blueprint                write the Blueprint {body, expectedRevision?}
 *   POST /api/plans/:id/questions                put cards in the deck {questions: [...]}
 *   POST /api/plans/:id/questions/:key/answer    the owner answers {answer, note?}
 *   POST /api/plans/:id/questions/:key/park      the owner puts a card to the back
 *   POST /api/plans/:id/questions/:key/withdraw  the planner takes a card back
 */

export type PlanServerLedger = Pick<
  LedgerApi,
  | 'createPlan'
  | 'listPlans'
  | 'getPlanView'
  | 'archivePlan'
  | 'recordPlanBlueprint'
  | 'askPlanQuestions'
  | 'answerPlanQuestion'
  | 'parkPlanQuestion'
  | 'withdrawPlanQuestion'
>;

export interface PlanServerOptions {
  readonly config: Pick<GruCommandConfig, 'auth' | 'managedRepos'>;
  readonly ledger: PlanServerLedger;
  readonly log?: Log;
}

export interface PlanServer {
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
}

/** A whole Blueprint (200 000 characters, up to four bytes each, JSON-escaped) fits. */
export const PLAN_MAX_BODY_BYTES = 1024 * 1024;

const PREFIX = '/api/plans';

export function createPlanServer(options: PlanServerOptions): PlanServer {
  const log = options.log ?? (() => {});
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const ledger = options.ledger;
  const isManagedRepo = (name: string): boolean => options.config.managedRepos.includes(name);

  function json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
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
        if (seen > PLAN_MAX_BODY_BYTES) {
          rejected = true;
          chunks.length = 0;
          // Keep draining: destroying the request races the response write,
          // and the caller would see a reset instead of the 413.
          rejectBody(new BodyError(413, `request body exceeds ${PLAN_MAX_BODY_BYTES} bytes`));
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
            rejectBody(new BodyError(400, 'request body must be a JSON object'));
            return;
          }
          resolveBody(parsed as Record<string, unknown>);
        } catch {
          rejectBody(new BodyError(400, 'request body is not valid JSON'));
        }
      });
      req.on('error', (error: Error) => {
        if (!rejected) rejectBody(new BodyError(400, String(error)));
      });
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const segments = path.slice(PREFIX.length).split('/').filter((segment) => segment !== '');
    const method = req.method ?? 'GET';
    if (!authed(req, res)) return;
    if (method !== 'GET' && method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' });
      return;
    }
    // The body listener is attached before anything else runs: the service
    // has already resumed the request, so a later listener would miss it.
    const body = method === 'POST' ? await readBody(req) : {};

    if (segments.length === 0) {
      if (method === 'GET') {
        json(res, 200, { plans: ledger.listPlans() });
        return;
      }
      const plan = ledger.createPlan(parsePlanCreate(body, isManagedRepo));
      log('info', 'plan created', { plan_id: plan.id, repo: plan.repo });
      json(res, 201, { plan });
      return;
    }

    const planId = segments[0] ?? '';
    assertPlanId(planId);
    if (segments.length === 1 && method === 'GET') {
      json(res, 200, ledger.getPlanView(planId));
      return;
    }
    if (method !== 'POST') {
      json(res, 404, { error: 'not_found', path });
      return;
    }
    if (segments.length === 2 && segments[1] === 'archive') {
      json(res, 200, { plan: ledger.archivePlan(planId) });
      return;
    }
    if (segments.length === 2 && segments[1] === 'blueprint') {
      const unknown = Object.keys(body).find((key) => key !== 'body' && key !== 'expectedRevision');
      if (unknown !== undefined) throw new PlanError('plan_invalid', `blueprint has an unknown field "${unknown}" (allowed: body, expectedRevision)`);
      const expected = body['expectedRevision'];
      if (expected !== undefined && (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0)) {
        throw new PlanError('plan_invalid', 'expectedRevision must be a whole number, 0 for a first Blueprint');
      }
      const blueprint = ledger.recordPlanBlueprint(planId, {
        body: parseBlueprintBody(body['body']),
        ...(expected === undefined ? {} : { expectedRevision: expected }),
      });
      json(res, 200, { blueprint });
      return;
    }
    if (segments.length === 2 && segments[1] === 'questions') {
      const unknown = Object.keys(body).find((key) => key !== 'questions');
      if (unknown !== undefined) throw new PlanError('plan_invalid', `the body has an unknown field "${unknown}" (allowed: questions)`);
      json(res, 201, { questions: ledger.askPlanQuestions(planId, parsePlanQuestions(body['questions'])) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'questions') {
      const key = segments[2] ?? '';
      assertQuestionKey(key);
      if (segments[3] === 'answer') {
        json(res, 200, { question: ledger.answerPlanQuestion(planId, key, body) });
        return;
      }
      if (segments[3] === 'park') {
        json(res, 200, { question: ledger.parkPlanQuestion(planId, key) });
        return;
      }
      if (segments[3] === 'withdraw') {
        json(res, 200, { question: ledger.withdrawPlanQuestion(planId, key) });
        return;
      }
    }
    json(res, 404, { error: 'not_found', path });
  }

  return {
    requestHook(req, res, path): boolean {
      if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false;
      handle(req, res, path).catch((error: unknown) => {
        const refused = error instanceof PlanError || error instanceof BodyError;
        const status = refused ? error.status : 500;
        const code = error instanceof PlanError ? error.code
          : error instanceof BodyError ? (error.status === 413 ? 'body_too_large' : 'plan_invalid') : 'plan_failed';
        const detail = String(error instanceof Error ? error.message : error);
        log(refused ? 'info' : 'error', 'plan api request refused', { method: req.method, path, status, error: code, detail });
        if (!res.headersSent) json(res, status, { error: code, detail });
      });
      return true;
    },
  };
}

class BodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'BodyError';
  }
}
