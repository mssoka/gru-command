/**
 * Reads one of Gru's "How it works" drawings (`GET /api/explainers/:id`,
 * docs/UI.md "How it works in Gru's chat") with the instance token, like the
 * plan routes. What comes back is held to the drawing's own parser
 * (src/explainers/explainer-doc.ts), so the page never draws a flow GC
 * would refuse. Failures come back in words for the card to show.
 */

import {
  EXPLAINER_ID_PATTERN,
  parseExplainerBody,
  type ExplainerDocument,
} from '../../../src/explainers/explainer-doc.js';

/** Why a drawing could not be read, in words an owner reads on the card. */
export class ExplainerReadError extends Error {
  constructor(readonly code: 'not_found' | 'refused' | 'unreachable' | 'unreadable', message: string) {
    super(message);
    this.name = 'ExplainerReadError';
  }
}

export interface ExplainerClientOptions {
  readonly token: string;
  readonly host: string;
  readonly secure?: boolean;
  readonly timeoutMs?: number;
  /** Tests hand in their own. */
  readonly fetch?: typeof fetch;
}

export class ExplainerClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ExplainerClientOptions) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** The drawing, or an {@link ExplainerReadError} saying why not. */
  async get(id: string): Promise<ExplainerDocument> {
    if (!EXPLAINER_ID_PATTERN.test(id)) throw new ExplainerReadError('not_found', 'This card names no drawing GC knows.');
    const url = `${this.options.secure === false ? 'http' : 'https'}://${this.options.host}/api/explainers/${encodeURIComponent(id)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.options.token}` },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000),
      });
    } catch {
      throw new ExplainerReadError('unreachable', 'GC did not answer.');
    }
    if (response.status === 404) throw new ExplainerReadError('not_found', 'GC no longer has this drawing.');
    if (!response.ok) throw new ExplainerReadError('refused', `GC would not send it (${response.status}).`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ExplainerReadError('unreadable', 'What GC sent could not be read.');
    }
    return drawingOf(body, id);
  }
}

/** The served drawing, held to the parser: its id is the one asked for. */
export function drawingOf(body: unknown, id: string): ExplainerDocument {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new ExplainerReadError('unreadable', 'What GC sent is not a drawing.');
  const { id: servedId, createdAt, ...rest } = body as Record<string, unknown>;
  if (servedId !== id || typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    throw new ExplainerReadError('unreadable', 'What GC sent is not this drawing.');
  }
  try {
    return { id, createdAt, ...parseExplainerBody(rest) };
  } catch {
    throw new ExplainerReadError('unreadable', 'GC sent a drawing this page cannot draw.');
  }
}
