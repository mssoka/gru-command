import {
  backoffDelayMs,
  isRateLimitErrorText,
  pacingExhaustedPayload,
  pacingRecoveredPayload,
  pacingRetryPayload,
  type PacingExhaustedPayload,
  type PacingRecoveredPayload,
  type PacingRetryPayload,
  type RateLimitBackoffPolicy,
} from './pacing.js';
import { isProviderPolicyRefusal } from '../supervision/failure-class.js';

/** The provider refused this attempt on policy grounds (#681). Thrown by a
 * workflow that saw the refusal on its own turn, typed or in text, so the
 * evidence survives the trip to every retry and admission decision. Never
 * retried: resending the refused prompt is exactly what it forbids. */
export class ProviderPolicyRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderPolicyRefusalError';
  }
}

/** A recognized provider policy refusal: the named error, or the exact
 * machine form in the thrown text. Missing evidence is not a refusal. */
export function isProviderPolicyRefusalError(error: unknown): boolean {
  return error instanceof ProviderPolicyRefusalError ||
    isProviderPolicyRefusal(error instanceof Error ? error.message : String(error));
}

/** Canonical pacing.auto-retry* payloads (shared with the supervisor's
 * minion-turn producer via the builders in pacing.ts). */
export interface RetryEvent {
  readonly kind: 'pacing.auto-retry' | 'pacing.auto-retry-exhausted' | 'pacing.auto-retry-recovered';
  readonly payload: PacingRetryPayload | PacingExhaustedPayload | PacingRecoveredPayload;
}

export interface RateLimitRetryOptions {
  readonly policy: RateLimitBackoffPolicy | null;
  readonly record: (event: RetryEvent) => void;
  readonly signals?: readonly (AbortSignal | undefined)[];
  readonly sleep?: (ms: number, signals: readonly (AbortSignal | undefined)[]) => Promise<void>;
  readonly jitter?: (capMs: number) => number;
}

export function pacingSleep(ms: number, signals: readonly (AbortSignal | undefined)[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
    const cleanup = (): void => {
      clearTimeout(timer);
      for (const { signal, listener } of listeners) signal.removeEventListener('abort', listener);
    };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    for (const signal of signals) {
      if (signal === undefined) continue;
      const listener = (): void => { cleanup(); reject(new Error('pacing backoff aborted')); };
      if (signal.aborted) { listener(); return; }
      listeners.push({ signal, listener });
      signal.addEventListener('abort', listener, { once: true });
    }
  });
}

/** Workflow-owned retries: the operation cleans up its failed transport and
 * releases admission before throwing. Only rate limits retry; cancellation,
 * recorder failures, provider policy refusals (even rate-limit-shaped ones)
 * and non-rate-limit errors fail loudly. */
export async function withRateLimitRetries<T>(
  operation: () => Promise<T>,
  options: RateLimitRetryOptions,
): Promise<T> {
  const signals = options.signals ?? [];
  const policy = options.policy;
  let retry = 0;
  for (;;) {
    if (signals.some((signal) => signal?.aborted === true)) throw new Error('pacing backoff aborted');
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      const text = String(error);
      if (signals.some((signal) => signal?.aborted === true) || policy === null ||
        isProviderPolicyRefusalError(error) || !isRateLimitErrorText(text, policy.patterns)) throw error;
      if (retry >= policy.maxRetries) {
        options.record({ kind: 'pacing.auto-retry-exhausted', payload: pacingExhaustedPayload(retry, policy.maxRetries, text) });
        throw error;
      }
      retry += 1;
      const delay = backoffDelayMs(retry, policy.baseMs, policy.maxMs, options.jitter ?? ((cap) => Math.random() * cap));
      options.record({ kind: 'pacing.auto-retry', payload: pacingRetryPayload(retry, policy.maxRetries, delay, text) });
      await (options.sleep ?? pacingSleep)(delay, signals);
      continue;
    }
    // retry > 0 proves a retry was scheduled, so policy was non-null on the
    // failing pass; the guard is the static shape of that invariant, not a
    // behavior switch.
    if (retry > 0 && policy !== null) {
      options.record({ kind: 'pacing.auto-retry-recovered', payload: pacingRecoveredPayload(retry, policy.maxRetries) });
    }
    return result;
  }
}
