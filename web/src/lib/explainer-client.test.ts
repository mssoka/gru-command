import { describe, expect, it } from 'vitest';
import { MOCK_EXPLAINER_ID, mockExplainer } from '../../mock/explainers.js';
import { drawingOf, ExplainerClient, ExplainerReadError } from './explainer-client.js';

/**
 * Reading one of Gru's drawings (`GET /api/explainers/:id`): the token
 * goes with it, what comes back is held to the drawing's parser, and every
 * failure comes back in words for the card.
 */

const DRAWING = mockExplainer(MOCK_EXPLAINER_ID)!;

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function client(answer: () => Promise<Response>, calls: Call[] = []): ExplainerClient {
  return new ExplainerClient({
    token: 'tok',
    host: 'gc.local:8788',
    secure: false,
    fetch: (input, init) => {
      calls.push({ url: String(input), init });
      return answer();
    },
  });
}

const json = (body: unknown, status = 200): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

async function failure(promise: Promise<unknown>): Promise<ExplainerReadError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExplainerReadError) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('ExplainerClient', () => {
  it('reads the drawing by id with the instance token', async () => {
    const calls: Call[] = [];
    const drawing = await client(() => json(DRAWING), calls).get(MOCK_EXPLAINER_ID);
    expect(drawing).toEqual(DRAWING);
    expect(calls.map((call) => call.url)).toEqual([`http://gc.local:8788/api/explainers/${MOCK_EXPLAINER_ID}`]);
    expect(calls[0]!.init?.headers).toEqual({ authorization: 'Bearer tok' });
  });

  it('says why not, in words', async () => {
    expect(await failure(client(() => json({ error: 'explainer_not_found' }, 404)).get(MOCK_EXPLAINER_ID))).toMatchObject({ code: 'not_found', message: 'GC no longer has this drawing.' });
    expect(await failure(client(() => json({ error: 'nope' }, 503)).get(MOCK_EXPLAINER_ID))).toMatchObject({ code: 'refused', message: 'GC would not send it (503).' });
    expect(await failure(client(() => Promise.reject(new TypeError('fetch failed'))).get(MOCK_EXPLAINER_ID))).toMatchObject({ code: 'unreachable', message: 'GC did not answer.' });
    expect(await failure(client(() => Promise.resolve(new Response('<html>', { status: 200 }))).get(MOCK_EXPLAINER_ID))).toMatchObject({ code: 'unreadable', message: 'What GC sent could not be read.' });
  });

  it('asks for nothing when the id is not a drawing’s', async () => {
    const calls: Call[] = [];
    expect(await failure(client(() => json(DRAWING), calls).get('../board'))).toMatchObject({ code: 'not_found' });
    expect(calls).toEqual([]);
  });
});

describe('drawingOf', () => {
  it('holds what came to the parser: its own id, a time, a flow GC would draw', () => {
    expect(drawingOf(JSON.parse(JSON.stringify(DRAWING)), DRAWING.id)).toEqual(DRAWING);
    expect(() => drawingOf({ ...DRAWING, id: 'exp-000000000000' }, DRAWING.id)).toThrow('What GC sent is not this drawing.');
    expect(() => drawingOf({ ...DRAWING, createdAt: 'soon' }, DRAWING.id)).toThrow('What GC sent is not this drawing.');
    expect(() => drawingOf({ ...DRAWING, extra: true }, DRAWING.id)).toThrow('GC sent a drawing this page cannot draw.');
    expect(() => drawingOf({ ...DRAWING, flow: { lanes: [], steps: [] } }, DRAWING.id)).toThrow('GC sent a drawing this page cannot draw.');
    expect(() => drawingOf([], DRAWING.id)).toThrow('What GC sent is not a drawing.');
  });
});
