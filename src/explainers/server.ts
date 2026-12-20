import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import type { GruCommandConfig } from '../config.js';
import type { LedgerApi } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import { ExplainerDocumentError, explainerShownSteps } from './explainer-doc.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Gru's "How it works" drawings over HTTP (2026-12-20, docs/EXPLAINERS.md).
 * Gru has no typed tools on every runtime, so he draws here with curl and
 * the instance token, the way Margo writes her Blueprint.
 *
 *   POST /api/explainers       draw {title, asked?, sources, flow}; the card goes into Gru's chat
 *   GET  /api/explainers/:id   the whole drawing
 *
 * A job token is refused before any route here sees it (src/job-token.ts,
 * `jobTokenRouteGate`), as on the plan routes. A drawing is never edited:
 * a correction is a new drawing with a new id.
 */

/** 512 KiB. The largest drawing is about 36 000 characters of text (40
 * steps of a 60-character title and sub, 600 characters of what happens
 * and three 30-character branch labels, plus six lanes, the title, the
 * question and twelve 200-character sources): at the six bytes of a
 * `\uXXXX` escape each, with every id and field name, it stays near
 * 240 000 bytes. */
export const EXPLAINER_MAX_BODY_BYTES = 512 * 1024;

const PREFIX = '/api/explainers';

/** What the routes need of the chat: post the card into the active chat.
 * False when the chat would not take it (the service is stopping, or too
 * many cards wait for a New chat to finish). */
export interface ExplainerChat {
  surfaceExplainer(card: { readonly id: string; readonly title: string; readonly steps: number }): boolean;
}

export interface ExplainerServerOptions {
  readonly config: Pick<GruCommandConfig, 'auth'>;
  readonly ledger: Pick<LedgerApi, 'recordExplainer' | 'getExplainer'>;
  readonly chat: ExplainerChat;
  readonly log?: Log;
}

export interface ExplainerServer {
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
}

/** A request refused by name, with its status. */
class ExplainerRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'ExplainerRequestError';
  }
}

export function createExplainerServer(options: ExplainerServerOptions): ExplainerServer {
  const log = options.log ?? (() => {});
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);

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
    const match = typeof header === 'string' ? /^Bearer (.+)$/u.exec(header.trim()) : null;
    const token = match === null ? null : match[1] ?? null;
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  /** The body as JSON, refused by name past `EXPLAINER_MAX_BODY_BYTES` or
   * when it is not JSON. The shape is the parser's to judge. */
  function readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        seen += chunk.length;
        if (seen > EXPLAINER_MAX_BODY_BYTES) {
          rejected = true;
          chunks.length = 0;
          // Keep draining: destroying the request races the response write.
          rejectBody(new ExplainerRequestError(413, 'explainer_too_large',
            `the drawing's body is over ${EXPLAINER_MAX_BODY_BYTES} bytes; a drawing of at most 40 steps fits well within it, so send a smaller one`));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (rejected) return;
        try {
          resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown);
        } catch {
          rejectBody(new ExplainerDocumentError([{ at: 'body', message: 'is not valid JSON' }], 0));
        }
      });
      req.on('error', (error: Error) => {
        if (!rejected) rejectBody(new ExplainerRequestError(400, 'bad_request', String(error)));
      });
    });
  }

  async function draw(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const drawing = options.ledger.recordExplainer(body);
    const steps = explainerShownSteps(drawing.flow);
    log('info', 'explainer drawn', { id: drawing.id, steps, sources: drawing.sources.length });
    // Stored first, so the page can read the drawing the moment its card
    // arrives; then the card goes into the chat.
    let posted: boolean;
    let why = 'the service is stopping, or too many cards wait for a New chat to finish';
    try {
      posted = options.chat.surfaceExplainer({ id: drawing.id, title: drawing.title, steps });
    } catch (error) {
      posted = false;
      why = error instanceof Error ? error.message : String(error);
      log('error', 'explainer card could not be posted', { id: drawing.id, error: why });
    }
    if (!posted) {
      json(res, 503, {
        error: 'explainer_not_posted',
        id: drawing.id,
        detail: `GC stored the drawing as ${drawing.id}, but its card did not reach the chat (${why}). Tell the owner in a sentence; send the drawing again once GC is back.`,
      });
      return;
    }
    json(res, 201, { id: drawing.id, title: drawing.title, steps, createdAt: drawing.createdAt });
  }

  function read(res: ServerResponse, rawId: string): void {
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      throw new ExplainerRequestError(404, 'explainer_not_found', 'GC has no such drawing');
    }
    const drawing = options.ledger.getExplainer(id);
    if (drawing === null) throw new ExplainerRequestError(404, 'explainer_not_found', 'GC has no such drawing');
    json(res, 200, drawing);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!authed(req, res)) {
      req.resume();
      return;
    }
    const segments = path.slice(PREFIX.length).split('/').filter((segment) => segment !== '');
    const method = req.method ?? 'GET';
    if (segments.length === 0) {
      if (method !== 'POST') throw new ExplainerRequestError(405, 'method_not_allowed', 'draw with POST /api/explainers; read one with GET /api/explainers/:id');
      await draw(req, res);
      return;
    }
    if (segments.length === 1) {
      if (method !== 'GET') throw new ExplainerRequestError(405, 'method_not_allowed', 'a drawing is never edited: read it with GET, and draw a correction with POST /api/explainers');
      read(res, segments[0]!);
      return;
    }
    throw new ExplainerRequestError(404, 'not_found', 'no such route: POST /api/explainers or GET /api/explainers/:id');
  }

  return {
    requestHook(req, res, path) {
      if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return false;
      handle(req, res, path).catch((error: unknown) => {
        req.resume();
        if (error instanceof ExplainerDocumentError) {
          // The problems go to the caller only: they quote what was sent.
          log('info', 'explainer refused', { method: req.method, path, status: 400, problems: error.problems.length + error.more });
          if (!res.headersSent) json(res, 400, { error: 'bad_explainer', problems: error.problems, more: error.more });
          return;
        }
        if (error instanceof ExplainerRequestError) {
          log('info', 'explainer request refused', { method: req.method, path, status: error.status, error: error.code });
          if (!res.headersSent) json(res, error.status, { error: error.code, detail: error.message });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        log('error', 'explainer request failed', { method: req.method, path, status: 500, error: message });
        if (!res.headersSent) json(res, 500, { error: 'explainer_failed', detail: 'the drawing request failed inside GC; the service log has the cause' });
      });
      return true;
    },
  };
}
