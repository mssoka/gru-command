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
 *     any other resolved card is 409 `not_open`;
 *   - a card the owner already acknowledged is closed as far as the owner is
 *     concerned, so its record is not rewritten (409 `acknowledged`). Only an
 *     escalation written before typed decisions were required can be one.
 *
 * The caller may declare only `by: "gru"` (the route refuses anything else):
 * this route withdraws Gru's own escalations. The declaration is not proof,
 * because the board's shared bearer proves a paired caller, never an actor,
 * so the route logs it and the durable row keeps the existing
 * `producer-withdrawn` shape.
 *
 * See docs/FOR-YOU.md for the written standard.
 */

import { notificationIsDecided } from '../ledger/notification-decision.js';
import { isRefusedReasonCharacter } from './owner-language.js';

export const WITHDRAWAL_ROUTE_KIND = 'gru.owner-escalation';

/** The row facts the route's eligibility decision needs (structural, so this
 * module never imports the ledger and cannot cycle with it). */
export interface WithdrawableCard {
  readonly kind: string;
  readonly routing: 'fyi' | 'action-required' | 'needs-owner';
  readonly ackedAt: string | null;
  readonly decidedAt: string | null;
  readonly decidedOption: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
}

/** Why the route refuses a withdrawal. The HTTP surface maps these to
 * `409 decision_refused`; a blank `by`/`reason` or a `by` other than "gru" is
 * a 400 before this module, and an unknown id is a 404. */
export type WithdrawalRefusalCode = 'not_withdrawable' | 'decision_recorded' | 'not_open' | 'acknowledged';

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
  if (notificationIsDecided(card)) {
    return refused(
      'decision_recorded',
      `notification "${id}" already records an owner decision; it is follow-through debt and goes through /disposition, never withdrawn`,
    );
  }
  if (card.resolvedAt !== null) {
    if (card.resolvedBy === 'producer-withdrawn') return { kind: 'replay' };
    return refused('not_open', `notification "${id}" is already resolved`);
  }
  if (card.ackedAt !== null) {
    return refused('acknowledged', `notification "${id}" was already acknowledged by the owner; its record is left as it is`);
  }
  return { kind: 'allowed' };
}

/** True when a withdrawal reason carries a character it may not. The reason is
 * the card's single-line `Result:` text, so on top of everything the shared
 * owner-reason class refuses it takes no tab, no line feed and no Unicode
 * format character (`\p{Cf}`: zero-width marks, soft hyphen, bidi controls,
 * U+FEFF and their peers), which can hide or reorder what the owner reads.
 * Built on the shared class, so the two cannot drift apart. */
export function hasForbiddenControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || isRefusedReasonCharacter(code) || /\p{Cf}/u.test(char)) return true;
  }
  return false;
}
