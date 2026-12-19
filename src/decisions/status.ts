import type { DecisionFailureReason } from './types.js';

/**
 * Jev, the optional outside decision provider, is removed (owner ruling
 * 2026-12-19). The board's Jev chip, its Settings card and `/health` still
 * read this shape, so the service reports one fixed status: off. It leaves
 * with the chip.
 */
export interface DecisionRuntimeStatus {
  readonly enabled: boolean;
  readonly status: 'disabled' | 'checking' | 'ready' | 'degraded';
  readonly reason: DecisionFailureReason | null;
  readonly model: string;
  readonly endpoint: string;
  readonly credentialPresent: boolean;
  readonly credentialSource: 'environment' | 'file' | 'none';
  readonly checkedAt: string | null;
  /** Unique to this service process. */
  readonly incarnation: string;
  readonly generation: number;
}

/** The one status a service reports for Jev: off, since `checkedAt`. */
export function jevOffStatus(
  shown: { readonly model: string; readonly endpoint: string },
  checkedAt: string,
  incarnation: string,
): DecisionRuntimeStatus {
  return {
    enabled: false,
    status: 'disabled',
    reason: 'disabled',
    model: shown.model,
    endpoint: shown.endpoint,
    credentialPresent: false,
    credentialSource: 'none',
    checkedAt,
    incarnation,
    generation: 1,
  };
}

/** The notification center calls {@link closeJevIncidents} makes. */
export interface JevIncidentCloser {
  resolveIncidents(kindPrefix: string, by: string): readonly unknown[];
  post(input: {
    kind: string;
    routing: 'fyi';
    severity: 'info';
    title: string;
    detail: string;
  }): unknown;
}

/** What every Jev-off start did, kept now that Jev is gone: close the
 * provider-degraded incidents an enabled Jev left open and, when one closed,
 * say so once in the feed. Returns how many closed. */
export function closeJevIncidents(notifications: JevIncidentCloser): number {
  const closed = notifications.resolveIncidents('decisions.degraded.', 'decisions-runtime').length;
  if (closed > 0) {
    notifications.post({
      kind: 'decisions.disabled',
      routing: 'fyi',
      severity: 'info',
      title: 'Jev decision routing disabled',
      detail: 'Deterministic routing is active; no new Jev requests will start.',
    });
  }
  return closed;
}
