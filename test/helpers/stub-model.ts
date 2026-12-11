import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { Api, AssistantMessage, Context, JsonObject, Model, Provider, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Stub model provider for offline SDK round-trips.
 *
 * Registers a fake provider into a REAL offline ModelRuntime, so tests
 * exercise the genuine createAgentSession → prompt → stream path with
 * zero network and zero ~/.pi reads (auth/models point at tmp paths).
 */

export const STUB_PROVIDER_ID = 'gru-stub';
export const STUB_MODEL_ID = 'stub-model';

export interface StubTurn {
  /** Text deltas emitted in order. */
  readonly deltas: readonly string[];
  /** Thinking deltas emitted before text. */
  readonly thinking?: readonly string[];
  /** Keep the turn open until this resolves (single-writer tests). */
  readonly hold?: Promise<void>;
  /** With `hold`: settle the held stream when the request signal aborts,
   * ending it with an aborted message like a real provider transport. */
  readonly honorAbort?: boolean;
  /** Fail the turn with an error after the deltas. */
  readonly error?: string;
  /** Override the terminal assistant stop reason (e.g. 'length' for a
   * truncated completion) instead of deriving it from error/toolCall. */
  readonly stopReason?: 'stop' | 'error' | 'toolUse' | 'length';
  /** Emit a tool call (the session executes the tool, then calls again). */
  readonly toolCall?: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> };
  /** Multiple calls in ONE assistant invocation (native batch ordering tests). */
  readonly toolCalls?: readonly NonNullable<StubTurn['toolCall']>[];
  /** Reported assistant usage tokens — drives native compaction thresholds. */
  readonly usageTokens?: number;
  /** Answer this turn with a real pi-ai transport instead of the scripted
   * stream (e.g. the openai-codex stream over a fake fetch), receiving the
   * session's own stream options. It owns the whole turn: no other field
   * may be set beside it. */
  readonly transport?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
}

export interface StubImage {
  readonly data: string;
  readonly mimeType: string;
}

export interface StubCall {
  readonly prompt: string;
  readonly imageCount: number;
  readonly images: readonly StubImage[];
  /** True when a held stream settled because its request signal aborted. */
  aborted: boolean;
}

function makeStubModel(input: readonly ('text' | 'image')[] = ['text']): Model<Api> {
  return {
    id: STUB_MODEL_ID,
    name: 'Stub Model',
    api: 'gru-stub' as Api,
    provider: STUB_PROVIDER_ID,
    baseUrl: 'stub://local',
    reasoning: true,
    input: [...input],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_096,
  };
}

function zeroUsage() {
  return {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** Usage with internally consistent totals (input + the one output token). */
function countedUsage(inputTokens: number) {
  return {
    input: inputTokens,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: inputTokens + 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeMessage(
  text: string,
  stopReason: 'stop' | 'error' | 'toolUse' | 'length',
  errorMessage?: string,
  toolCalls?: readonly { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }[],
  usageTokens?: number,
): AssistantMessage {
  const content: unknown[] = [];
  for (const toolCall of toolCalls ?? []) {
    content.push({
      type: 'toolCall',
      id: toolCall.id,
      name: toolCall.name,
      arguments: toolCall.args,
    });
  }
  if (text !== '') content.push({ type: 'text', text });
  return {
    role: 'assistant',
    content,
    api: 'gru-stub',
    provider: STUB_PROVIDER_ID,
    model: STUB_MODEL_ID,
    usage: usageTokens !== undefined ? countedUsage(usageTokens) : zeroUsage(),
    stopReason,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

function lastUserPrompt(context: Context): {
  text: string;
  imageCount: number;
  images: StubImage[];
} {
  let userIndex = -1;
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    if (context.messages[i]?.role === 'user') {
      userIndex = i;
      break;
    }
  }
  if (userIndex === -1) return { text: '(no user message)', imageCount: 0, images: [] };
  const message = context.messages[userIndex]!;
  const content = message.content;
  let text = typeof content === 'string'
    ? content
    : content.filter((block) => block.type === 'text').map((block) => block.text).join('');
  const images = typeof content === 'string'
    ? []
    : content
        .filter((block) => block.type === 'image')
        .map((block) => ({ data: block.data, mimeType: block.mimeType }));
  for (let i = userIndex + 1; i < context.messages.length; i += 1) {
    const trailing = context.messages[i];
    if (trailing?.role !== 'toolResult') continue;
    const resultText = typeof trailing.content === 'string'
      ? trailing.content
      : (Array.isArray(trailing.content) ? trailing.content : [])
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('');
    text += `\n[TOOL_RESULT ${String(trailing.toolName)}] ${resultText}`;
  }
  return { text, imageCount: images.length, images };
}

export type StubResponder = (prompt: string, callIndex: number) => StubTurn;

/** A turn's fields that exclude each other, checked synchronously. */
function assertStubTurn(turn: StubTurn): StubTurn {
  if (turn.toolCall !== undefined && turn.toolCalls !== undefined) throw new Error('stub turn must not supply both toolCall and toolCalls');
  if (turn.transport !== undefined && Object.keys(turn).some((key) => key !== 'transport' && key !== 'deltas')) {
    throw new Error('a stub turn answered by a real transport carries no scripted fields');
  }
  return turn;
}

export class StubScript {
  private turns: StubTurn[];
  private readonly responder: StubResponder | null;
  readonly calls: StubCall[] = [];

  constructor(turns: readonly StubTurn[] | StubResponder) {
    this.turns = typeof turns === 'function' ? [] : [...turns];
    this.responder = typeof turns === 'function' ? turns : null;
    // A dishonest fixture fails where it is written (#363), never inside a
    // detached producer whose rejection nothing observes.
    for (const turn of this.turns) assertStubTurn(turn);
  }

  next(prompt: string, images: StubImage[] = []): StubTurn {
    this.calls.push({ prompt, imageCount: images.length, images, aborted: false });
    return assertStubTurn(this.responder?.(prompt, this.calls.length - 1) ?? this.turns.shift() ?? { deltas: ['stub: ', 'ok'] });
  }
}

function isolatedPaths(): { authPath: string; modelsPath: string } {
  const home = mkdtempSync(join(tmpdir(), 'gru-command-stub-'));
  return { authPath: join(home, 'auth.json'), modelsPath: join(home, 'models.json') };
}

/** An offline runtime with NO usable provider — for fail-loud paths. */
export async function makeIsolatedModelRuntime(): Promise<ModelRuntime> {
  const { authPath, modelsPath } = isolatedPaths();
  return ModelRuntime.create({
    refreshOnCreate: false,
    authPath,
    modelsPath,
  });
}

export async function makeStubModelRuntime(
  script: StubScript,
  options: {
    readonly input?: readonly ('text' | 'image')[];
    /** Skip the auth-cache refresh: hasConfiguredAuth() reports false for
     * every provider — the stale-snapshot shape of the product's shared
     * offline runtime (refreshOnCreate: false). Default: refresh. */
    readonly refreshAuthCache?: boolean;
  } = {},
): Promise<ModelRuntime> {
  const { authPath, modelsPath } = isolatedPaths();
  const runtime = await ModelRuntime.create({
    refreshOnCreate: false,
    authPath,
    modelsPath,
  });
  const model = makeStubModel(options.input);
  const streamTurn = (
    prompt: string,
    images: StubImage[],
    signal?: AbortSignal,
    request?: { readonly model: Model<Api>; readonly context: Context; readonly options: SimpleStreamOptions | undefined },
  ): AssistantMessageEventStream => {
    const turn = script.next(prompt, images);
    if (turn.transport !== undefined) {
      if (request === undefined) throw new Error('a stub turn answered by a real transport needs the simple stream request');
      return turn.transport(request.model, request.context, request.options);
    }
    // Fail loud on a dishonest fixture: honorAbort is meaningless without a
    // hold to settle and a request signal to observe, and the silent
    // fallbacks were how a wiring regression could go unnoticed.
    if (turn.honorAbort === true && (turn.hold === undefined || signal === undefined)) {
      throw new Error('stub honorAbort requires a hold and a request signal');
    }
    const call = script.calls[script.calls.length - 1]!;
    const stream = new AssistantMessageEventStream();
    const text = turn.deltas.join('');
    void (async () => {
      const toolCalls = turn.toolCalls ?? (turn.toolCall === undefined ? [] : [turn.toolCall]);
      const isTool = toolCalls.length > 0;
      const final = makeMessage(
        text,
        turn.stopReason ?? (turn.error !== undefined ? 'error' : isTool ? 'toolUse' : 'stop'),
        turn.error,
        toolCalls,
        turn.usageTokens,
      );
      stream.push({ type: 'start', partial: final });
      let index = 0;
      for (const delta of turn.thinking ?? []) {
        stream.push({ type: 'thinking_start', contentIndex: index, partial: final });
        stream.push({ type: 'thinking_delta', contentIndex: index, delta, partial: final });
        stream.push({ type: 'thinking_end', contentIndex: index, content: delta, partial: final });
        index += 1;
      }
      for (const toolCall of toolCalls) {
        stream.push({ type: 'toolcall_start', contentIndex: index, partial: final });
        stream.push({
          type: 'toolcall_end',
          contentIndex: index,
          toolCall: {
            type: 'toolCall',
            id: toolCall.id,
            name: toolCall.name,
            // SDK 1.x types tool-call arguments as JSON; scripted args are literals.
            arguments: toolCall.args as JsonObject,
          },
          partial: final,
        });
        index += 1;
      }
      if (text !== '') {
        stream.push({ type: 'text_start', contentIndex: index, partial: final });
        for (const delta of turn.deltas) {
          stream.push({ type: 'text_delta', contentIndex: index, delta, partial: final });
        }
        stream.push({ type: 'text_end', contentIndex: index, content: text, partial: final });
      }
      if (turn.hold !== undefined) {
        if (turn.honorAbort === true && signal !== undefined) {
          // Faithful transport: the held stream settles when the request
          // signal aborts, ending with an aborted assistant message. The
          // listener is detached when the hold wins, so a settled stream can
          // never read a later abort as its own.
          let abortedBySignal = false;
          let holdRejected = false;
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              abortedBySignal = true;
              resolve();
              return;
            }
            const onAbort = () => {
              abortedBySignal = true;
              resolve();
            };
            signal.addEventListener('abort', onAbort, { once: true });
            void turn.hold!.then(
              () => {
                signal.removeEventListener('abort', onAbort);
                resolve();
              },
              () => {
                holdRejected = true;
                signal.removeEventListener('abort', onAbort);
                resolve();
              },
            );
          });
          if (abortedBySignal) {
            call.aborted = true;
            const aborted = {
              ...final,
              stopReason: 'aborted',
              errorMessage: 'This operation was aborted',
            } as unknown as AssistantMessage;
            stream.push({ type: 'error', reason: 'aborted', error: aborted });
            stream.end(aborted);
            return;
          }
          if (holdRejected) {
            // A failed transport must not resolve as a successful stream: the
            // signal did not cause the hold's rejection.
            stream.push({ type: 'error', reason: 'error', error: final });
            stream.end(final);
            return;
          }
        } else {
          await turn.hold;
        }
      }
      if (turn.error !== undefined) {
        stream.push({ type: 'error', reason: 'error', error: final });
        stream.end(final);
        return;
      }
      stream.push({
        type: 'done',
        reason: final.stopReason as 'stop' | 'toolUse' | 'length',
        message: final,
      });
      stream.end(final);
    })();
    return stream;
  };
  const provider: Provider = {
    id: STUB_PROVIDER_ID,
    name: 'Gru Stub',
    auth: {
      apiKey: {
        name: 'stub key',
        resolve: async () => ({ auth: { apiKey: 'stub-key' }, source: 'stub' }),
      },
    },
    getModels: () => [model],
    stream: (m: Model<Api>, context: Context, options?: unknown) => {
      const { text, images } = lastUserPrompt(context);
      return streamTurn(text, images, (options as { signal?: AbortSignal } | undefined)?.signal);
    },
    streamSimple: (m: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
      const { text, images } = lastUserPrompt(context);
      return streamTurn(text, images, options?.signal, { model: m, context, options });
    },
  };
  runtime.registerNativeProvider(provider);
  // registerNativeProvider does not refresh the synchronous auth-status
  // cache; a targeted offline refresh makes hasConfiguredAuth() coherent
  // (the real boot path does the equivalent in its services layer).
  // Tests that must reproduce the STALE shape keep the cache cold.
  if (options.refreshAuthCache !== false) {
    await runtime.refresh({ allowNetwork: false, providers: [STUB_PROVIDER_ID] });
  }
  return runtime;
}
