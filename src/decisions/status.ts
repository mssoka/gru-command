/**
 * Jev, the optional outside decision provider, is removed (owner ruling
 * 2026-12-19), and so are its board chip, Settings card, status routes and
 * `/health` field. What stays is what every Jev-off start did.
 */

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
