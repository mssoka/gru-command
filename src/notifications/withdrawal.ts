/**
 * Withdrawal eligibility for the authenticated FOR YOU route.
 *
 * Withdrawal already exists as the producer's in-process path
 * (`LedgerApi.withdrawOwnerProposal`): an undecided card of a
 * producer-withdrawable kind closes with `resolved_by = 'producer-withdrawn'`,
 * a `resolution_detail`, and exactly one `notification.resolved` event with
 * `withdrawn: true`. This route extends that mechanism to the one kind Gru
 * could not reach by itself — its own typed escalation — and to nothing else:
 *
 *   - only `gru.owner-escalation` is in the route's scope; every other kind
 *     keeps its existing producer path (409 `not_withdrawable`);
 *   - a recorded decision is follow-through debt, open or already resolved
 *     (409 `decision_recorded`; `/disposition` owns it);
 *   - an already withdrawn card replays idempotently (200, no second event);
 *     any other resolved card is 409 `not_open`.
 *
 * The route's `by` is audited attribution only: the board's shared bearer
 * proves a paired caller, never an actor, so the route logs it and the
 * durable row keeps the existing `producer-withdrawn` shape.
 *
 * See docs/FOR-YOU.md for the written standard.
 */

export const WITHDRAWAL_ROUTE_KIND = 'gru.owner-escalation';

/** The row facts the route's eligibility decision needs (structural, so this
 * module never imports the ledger and cannot cycle with it). */
export interface WithdrawableCard {
  readonly kind: string;
  readonly routing: 'fyi' | 'action-required' | 'needs-owner';
  readonly decidedAt: string | null;
  readonly decidedOption: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
}

/** Why the route refuses a withdrawal. The HTTP surface maps these to
 * `409 decision_refused`; a blank `by`/`reason` is a 400 before this module
 * and an unknown id is a 404. */
export type WithdrawalRefusalCode = 'not_withdrawable' | 'decision_recorded' | 'not_open';

export type WithdrawalVerdict =
  | { readonly kind: 'allowed' }
  /** The same card is already withdrawn; answer it, write nothing. */
  | { readonly kind: 'replay' }
  | { readonly kind: 'refused'; readonly code: WithdrawalRefusalCode; readonly message: string };

function refused(code: WithdrawalRefusalCode, message: string): WithdrawalVerdict {
  return { kind: 'refused', code, message };
}

/** The one rule set for withdrawing `id` through the route. Pure: it reads
 * the row facts and writes nothing. A recorded decision is checked FIRST, so
 * a decided-then-resolved card is follow-through debt, never a silent 200. */
export function withdrawalVerdict(id: string, card: WithdrawableCard): WithdrawalVerdict {
  if (card.kind !== WITHDRAWAL_ROUTE_KIND) {
    return refused(
      'not_withdrawable',
      `notification "${id}" (${card.kind}) is not a Gru owner escalation; only a gru.owner-escalation card can be withdrawn by this route`,
    );
  }
  if (card.routing !== 'needs-owner') {
    return refused(
      'not_withdrawable',
      `notification "${id}" is ${card.routing}; only a needs-owner card is on the owner surface this route can withdraw`,
    );
  }
  if (card.decidedAt !== null) {
    return refused(
      'decision_recorded',
      `notification "${id}" already records decision "${card.decidedOption ?? ''}"; it is follow-through debt and goes through /disposition, never withdrawn`,
    );
  }
  if (card.resolvedAt !== null) {
    if (card.resolvedBy === 'producer-withdrawn') return { kind: 'replay' };
    return refused('not_open', `notification "${id}" is already resolved`);
  }
  return { kind: 'allowed' };
}

/** Reject every control character the owner's card must not carry: all C0
 * (newlines and tabs included), DEL and C1, the line/paragraph separators
 * (U+2028/U+2029) and the bidi embedding/override/isolate controls
 * (U+202A-U+202E, U+2066-U+2069), which could reorder the single-line
 * `Result:` text. Mirrors the reason class in `src/dispatch/owner-approvals.ts`,
 * with newlines/tabs refused as well. */
export function hasForbiddenControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}
