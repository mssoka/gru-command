/**
 * Withdrawing a FOR YOU card that no longer needs the owner.
 *
 * A withdrawal is NOT a decision, a resolution of the underlying condition or
 * a deletion: it says the question itself no longer needs an answer, recorded
 * by the party that posted it, with a reason. The card keeps its question and
 * its history; it merely leaves the owner's tray.
 *
 * The rules live here, apart from the ledger write and the HTTP route, so the
 * one authority can be read and pinned directly:
 *
 *   - only the card's producer may withdraw it, as the caller DECLARES it:
 *     the board's shared bearer proves a paired caller, not an actor, so the
 *     kind namespaces below are compared with the declared `by` (the same
 *     declared-actor limit as a disposition);
 *   - a card with a recorded decision is follow-through debt, never a
 *     withdrawal (`/disposition` owns it);
 *   - an owner-only stop is the owner's to settle, never an agent's to
 *     withdraw through this route. The owner-approval producer keeps its own
 *     internal rail: when the subject of an undecided approval itself ended,
 *     that service withdraws its confirmation CARD and ends the record
 *     `withdrawn`; it never settles the stop. The new route refuses the same
 *     card kind, so no agent can use it to hide a stop;
 *   - an already resolved/withdrawn card is a typed refusal, except an
 *     identical replay of the same withdrawal (idempotent, no second event).
 *
 * See docs/FOR-YOU.md for the written standard.
 */

/** Why a withdrawal cannot be recorded. These are the `code` values the HTTP
 * surface answers as a typed `409 decision_refused` (or 400 for a malformed
 * body, which never reaches this module). */
export type WithdrawalRefusalCode =
  | 'not_owner_decision'
  | 'owner_only_stop'
  | 'not_withdrawable'
  | 'not_poster'
  | 'decision_recorded'
  | 'not_open';

/** The row facts a withdrawal decision needs (structural, so this module
 * never imports the ledger and cannot cycle with it). */
export interface WithdrawableCard {
  readonly kind: string;
  readonly routing: 'fyi' | 'action-required' | 'needs-owner';
  readonly decidedAt: string | null;
  readonly decidedOption: string | null;
  readonly resolvedAt: string | null;
  readonly withdrawnAt: string | null;
  readonly withdrawnBy: string | null;
  readonly resolutionDetail: string | null;
}

export type WithdrawalVerdict =
  | { readonly kind: 'allowed' }
  /** The same withdrawal was already recorded; return the row, write nothing. */
  | { readonly kind: 'replay' }
  | { readonly kind: 'refused'; readonly code: WithdrawalRefusalCode; readonly message: string };

/** Kind namespaces name their producer, exactly as the rest of the service
 * names the party that posts a kind (Vector's proposals, onboarding's
 * proposals, GC's cleanups, Silas's recoveries). A namespace not listed here
 * has no producer, so this route cannot prove who posted it. */
const PRODUCER_PREFIXES: readonly { readonly prefix: string; readonly producer: string }[] = [
  { prefix: 'gru.', producer: 'gru' },
  { prefix: 'vector.', producer: 'vector' },
  { prefix: 'onboarding.', producer: 'onboarding' },
  { prefix: 'intake.', producer: 'intake' },
  { prefix: 'lessons.', producer: 'lessons' },
  { prefix: 'silas.', producer: 'silas' },
  // Owner approvals, worktree/disk cleanups, supervision notices and the
  // job-stop incident all belong to the service (GC).
  { prefix: 'owner-approval.', producer: 'gc' },
  { prefix: 'worktree', producer: 'gc' },
  { prefix: 'disk.', producer: 'gc' },
  { prefix: 'supervision.', producer: 'gc' },
  { prefix: 'job-stop-unproven', producer: 'gc' },
  // The optional decision helper reports through Gru's attention surface.
  { prefix: 'decisions.', producer: 'gru' },
];

/** Unprefixed owner kinds whose producer is still unambiguous. */
const PRODUCER_KINDS: Readonly<Record<string, string>> = {
  'port-squat': 'gc',
  'roll-port-squat': 'gc',
  'perkins-app-bundle-missing': 'gc',
};

/** The kind of a FOR YOU card, or null when this service cannot prove who
 * posted it. */
export function notificationProducer(kind: string): string | null {
  const exact = Object.hasOwn(PRODUCER_KINDS, kind) ? PRODUCER_KINDS[kind]! : null;
  if (exact !== null) return exact;
  for (const entry of PRODUCER_PREFIXES) {
    if (kind.startsWith(entry.prefix)) return entry.producer;
  }
  return null;
}

/** Owner-only stops are the owner's to settle; an agent never withdraws one
 * through this route. These are the stop confirmations the owner alone can
 * make — not the ordinary notices that merely mention a stopped or paused
 * thing (a sweep pause has its own producer path). The owner-approval
 * service's own reconcile may withdraw an undecided confirmation CARD when
 * its subject ended (see the module comment); that records the question as
 * withdrawn and never settles the stop. */
const OWNER_ONLY_STOP_KINDS: readonly string[] = [
  'job-stop-unproven',
  'owner-approval.recovery-owner-stop',
  'supervision.restart-cleanup-unconfirmed',
];
const OWNER_ONLY_STOP_PREFIXES: readonly string[] = [
  'job-stop-unproven:',
  'silas.recovery-owner-transfer.',
];

export function isOwnerOnlyStop(kind: string): boolean {
  return OWNER_ONLY_STOP_KINDS.includes(kind) || OWNER_ONLY_STOP_PREFIXES.some((prefix) => kind.startsWith(prefix));
}

function refused(code: WithdrawalRefusalCode, message: string): WithdrawalVerdict {
  return { kind: 'refused', code, message };
}

/** The one rule set for withdrawing `id`. Pure: it reads the row facts and
 * the caller's declared actor/reason, and writes nothing. `by` is compared
 * with the producer the kind carries; the route authenticates the caller,
 * not the name (see the module comment). */
export function withdrawalVerdict(
  id: string,
  card: WithdrawableCard,
  by: string,
  reason: string,
): WithdrawalVerdict {
  if (card.routing !== 'needs-owner') {
    return refused(
      'not_owner_decision',
      `notification "${id}" is ${card.routing}; only a FOR YOU card can be withdrawn`,
    );
  }
  if (isOwnerOnlyStop(card.kind)) {
    return refused(
      'owner_only_stop',
      `notification "${id}" (${card.kind}) is an owner-only stop; the owner settles it, and it is never withdrawn`,
    );
  }
  const producer = notificationProducer(card.kind);
  if (producer === null) {
    return refused(
      'not_withdrawable',
      `notification "${id}" (${card.kind}) has no known producer; it cannot be withdrawn`,
    );
  }
  if (producer !== by) {
    return refused(
      'not_poster',
      `notification "${id}" was posted by ${producer}; "${by}" did not post it`,
    );
  }
  if (card.decidedAt !== null) {
    return refused(
      'decision_recorded',
      `notification "${id}" already records decision "${card.decidedOption ?? ''}"; it is follow-through debt, never withdrawn`,
    );
  }
  if (card.resolvedAt !== null) {
    if (card.withdrawnAt !== null && card.withdrawnBy === by && card.resolutionDetail === reason) {
      return { kind: 'replay' };
    }
    return refused('not_open', `notification "${id}" is already resolved or withdrawn`);
  }
  return { kind: 'allowed' };
}
