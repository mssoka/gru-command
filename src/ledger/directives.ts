import { createHash } from 'node:crypto';
import type { DirectiveNativeBinding } from '../runtime/directive-checkpoint.js';
import type { ObligationState } from './states.js';

/**
 * Durable directive requests — typed vocabulary (phase 3 slice).
 *
 * A Silas directive is a request to run one implementing turn on a job
 * lane. Its durability contract (chief ruling 2026-09-28, phase 3):
 *
 * - An ATOMIC intent→dispatch claim is persisted BEFORE any prompt/spawn
 *   side effect. A row exists ⇒ the request was accepted; the absence of
 *   a row ⇒ nothing happened (a crash before the insert is provably
 *   side-effect-free and safe to re-request under the same identity).
 * - `dispatching` means side effects are POSSIBLE but native admission
 *   is unknown — never read as "safe to retry". Only positive no-effect
 *   proof plus current permission justifies a retry; absence of a
 *   receipt or an expired lease does not.
 * - `admitted` means a correlated `silas.directive-sent` event bound the
 *   request to an actual minion turn. Admitted without a terminal
 *   receipt is STILL in flight/unknown after a crash: no one fabricates
 *   `job.delivered` from it.
 * - `settled`/`failed` are terminal for the request id: a retry is a NEW
 *   decision with a NEW request id, never a silent replay of consumed
 *   authorization (recovered capacity is not permission — incident
 *   PR131/287e16f2). An owner abandonment is also `failed`, but it is no
 *   no-effect proof: its outcome and producer custody stay unknown.
 * - `retired` is the guarded, audited CONTROL closure for an interrupted
 *   request: the writer ceased (server-verified) and no correlated
 *   terminal receipt exists or can be fabricated. It claims neither
 *   delivery nor no-effect; the underlying work stays unfinished and a
 *   durable continuation hold keeps automation from resuming the lane
 *   until a NEW accepted request (fresh authorization) releases it.
 *
 * Idempotency identity is the caller's stable `request_id`: the same id
 * with the same canonical payload replays to the SAME row; the same id
 * with a different payload is a CONFLICT, not a new request. The lane is
 * single-writer: while ANY live request exists for the job, ANY different
 * request id (identified or not) fails CLOSED with the live request named
 * — only a replay of that same id proceeds, so a fresh id never starts a
 * second concurrent turn.
 */

/** Identity captured when a GitLab conflict directive was accepted. */
export interface GitLabConflictBinding {
  readonly prUrl: string;
  readonly episodeStartSeq: number;
}

/** A legacy or malformed payload is not a GitLab identity proof. */
export function readGitLabConflictBinding(value: unknown): GitLabConflictBinding | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  return typeof fields['prUrl'] === 'string' && fields['prUrl'] !== '' &&
    typeof fields['episodeStartSeq'] === 'number' && Number.isSafeInteger(fields['episodeStartSeq']) && fields['episodeStartSeq'] > 0
    ? { prUrl: fields['prUrl'], episodeStartSeq: fields['episodeStartSeq'] } : null;
}

/** The refusal that names the live request owning a lane (owner rule 5):
 * the ledger's intent and the GitLab conflict writer say the same thing. */
export function liveDirectiveConflictMessage(jobId: string, live: { readonly requestId: string; readonly state: string }): string {
  return `a directive for job "${jobId}" is already live (request ${live.requestId}, state ${live.state}) — ` +
    'retry with that SAME request_id, wait for it to settle, or reconcile it first; ' +
    'a different request id never starts a second concurrent turn on the lane';
}

export const DIRECTIVE_STATES = ['dispatching', 'admitted', 'settled', 'failed', 'retired'] as const;
export type DirectiveState = (typeof DIRECTIVE_STATES)[number];

export function isDirectiveState(value: string): value is DirectiveState {
  return (DIRECTIVE_STATES as readonly string[]).includes(value);
}

export function isDirectiveTerminal(state: DirectiveState): boolean {
  return state === 'settled' || state === 'failed' || state === 'retired';
}

/** The states a retirement may close (still owing completion). */
export type LiveDirectiveState = 'dispatching' | 'admitted';

/** The two admission classes a retirement must keep distinct: the request
 * never produced a correlated admission, or it was admitted without ever
 * producing a terminal receipt. Neither is success; neither is no-effect. */
export type DirectiveAdmissionClass = 'admission-unknown' | 'admitted-without-terminal';

export function directiveAdmissionClass(record: Pick<DirectiveRequestRecord, 'admissionSeq'>): DirectiveAdmissionClass {
  return record.admissionSeq === null ? 'admission-unknown' : 'admitted-without-terminal';
}

/** Typed refusals of the guarded retirement and abandonment transitions.
 * Every code maps to HTTP 409 at the route except `incomplete_context`, a
 * 400: the request is real and the caller must change state or evidence,
 * never retry blindly. `blockers` names the live ownership the service found
 * (never caller-supplied). */
export const DIRECTIVE_RETIREMENT_REFUSAL_CODES = [
  'directive_not_live',
  'retire_conflict',
  'request_mismatch',
  'terminal_receipt_present',
  'admission_evidence_incomplete',
  'stale_head',
  'stale_generation',
  'stale_authority',
  'lane_unavailable',
  'live_work',
  'incomplete_context',
  // Abandonment only: the service can verify cessation, so retire instead.
  'retirement_available',
] as const;
export type DirectiveRetirementRefusalCode = (typeof DIRECTIVE_RETIREMENT_REFUSAL_CODES)[number];

export class DirectiveRetirementError extends Error {
  readonly code: DirectiveRetirementRefusalCode;
  readonly blockers: readonly string[];

  constructor(code: DirectiveRetirementRefusalCode, message: string, blockers: readonly string[] = []) {
    super(message);
    this.name = 'DirectiveRetirementError';
    this.code = code;
    this.blockers = blockers;
  }
}

/** The canonical retirement intent: the caller's request/lane binding and
 * current generation/approved-authority expectations plus audit provenance.
 * The fingerprint over exactly these fields is the replay identity — a replay
 * with changed content is a conflict, never a second transition. The context
 * is all present (every live transition) or all absent (only the replay of a
 * row retired before the context existed). */
export interface DirectiveRetirementIntent {
  readonly requestId: string;
  readonly expectedJobId: string;
  readonly expectedState: LiveDirectiveState;
  readonly expectedPayloadHash: string;
  readonly expectedHead: string;
  /** The recovery obligation's generation, plan revision and state, each
   * null when no recovery obligation exists. */
  readonly expectedGeneration?: number | null;
  readonly expectedPlanRevision?: number | null;
  readonly expectedObligationState?: ObligationState | null;
  /** The current control epoch and approved work inputs. */
  readonly expectedAuthorityEpoch?: number;
  readonly expectedWorkRevision?: number;
  readonly expectedContractSha256?: string;
  readonly reason: string;
  readonly by: string;
}

/** The write-boundary context of a live retirement, in fingerprint order,
 * with the HTTP field each one arrives in. */
export const DIRECTIVE_RETIREMENT_CONTEXT = {
  expectedGeneration: 'expected_generation',
  expectedPlanRevision: 'expected_plan_revision',
  expectedObligationState: 'expected_obligation_state',
  expectedAuthorityEpoch: 'expected_authority_epoch',
  expectedWorkRevision: 'expected_work_revision',
  expectedContractSha256: 'expected_contract_sha256',
} as const;
const CONTEXT_KEYS = Object.keys(DIRECTIVE_RETIREMENT_CONTEXT) as (keyof typeof DIRECTIVE_RETIREMENT_CONTEXT)[];

/** Whether an intent carries the context: all of it, or none of it. A
 * partial context is a typed `incomplete_context` refusal naming the gaps. */
export function directiveRetirementHasContext(intent: DirectiveRetirementIntent): boolean {
  const missing = CONTEXT_KEYS.filter((key) => intent[key] === undefined);
  if (missing.length === CONTEXT_KEYS.length) return false;
  if (missing.length > 0) {
    throw new DirectiveRetirementError('incomplete_context',
      `directive retirement context is partial — missing ${missing.map((key) => DIRECTIVE_RETIREMENT_CONTEXT[key]).join(', ')}`);
  }
  return true;
}

export function directiveRetirementFingerprint(intent: DirectiveRetirementIntent): string {
  const context = directiveRetirementHasContext(intent) ? CONTEXT_KEYS.map((key) => intent[key]) : [];
  return createHash('sha256')
    .update(
      JSON.stringify([
        intent.requestId,
        intent.expectedJobId,
        intent.expectedState,
        intent.expectedPayloadHash,
        intent.expectedHead,
        ...context,
        intent.reason,
        intent.by,
      ]),
    )
    .digest('hex');
}

/** The non-terminal states: a request that still owes completion
 * (admission unknown or terminal receipt pending). Guard checks and boot
 * reconciliation MUST query these by state — the table is append-only, so
 * an unfiltered request_id page can never be the live set. */
export const LIVE_DIRECTIVE_STATES = ['dispatching', 'admitted'] as const satisfies readonly DirectiveState[];

/** The durable record of one directive request (current state; full
 * history is the events table). */
export interface DirectiveRequestRecord {
  readonly requestId: string;
  readonly jobId: string;
  /** The directive text exactly as accepted (audit identity). */
  readonly payload: string;
  /** sha256 of the canonical payload — the conflict check. */
  readonly payloadHash: string;
  readonly state: DirectiveState;
  /** events.seq watermark at acceptance; guarded events must post-date it. */
  readonly baselineSeq: number;
  /** Who accepted/dispatched this request (provenance, not authority). */
  readonly claim: { readonly holder: string; readonly since: string } | null;
  /** The correlated `silas.directive-sent` event, once native admission landed. */
  readonly admissionSeq: number | null;
  readonly admissionMinion: string | null;
  /** The correlated terminal `job.delivered` event, once the turn settled. */
  readonly deliverySeq: number | null;
  readonly attempts: number;
  readonly failReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Retirement audit facts (null unless `state` is `retired`). */
  readonly retiredAt: string | null;
  readonly retiredBy: string | null;
  readonly retireReason: string | null;
  /** Canonical-input fingerprint of the one retirement decision. */
  readonly retireFingerprint: string | null;
  /** The binding expectation the decision was made with — exposed so a
   * lost-response retry can reconstruct the identical canonical intent. */
  readonly retireExpectedState: LiveDirectiveState | null;
  readonly retireExpectedHead: string | null;
  /** The write-boundary context the retirement bound, so a lost-response
   * retry can rebuild the exact intent. A null `retireExpectedAuthorityEpoch`
   * marks a row retired before the context existed: every field is then
   * "not recorded" and only the original context-free intent replays.
   * Otherwise null generation, plan revision and obligation state mean no
   * recovery obligation existed. */
  readonly retireExpectedGeneration: number | null;
  readonly retireExpectedPlanRevision: number | null;
  readonly retireExpectedObligationState: ObligationState | null;
  readonly retireExpectedAuthorityEpoch: number | null;
  readonly retireExpectedWorkRevision: number | null;
  readonly retireExpectedContractSha256: string | null;
  /** Owner abandonment (the row is `failed`; set only by
   * `abandonLiveDirective`): who closed the request and why. It claims no
   * completion, no effect and no cessation. */
  readonly abandonedAt: string | null;
  readonly abandonedBy: string | null;
  readonly abandonReason: string | null;
  /** Continuation hold: set to the identity of the fresh accepted request
   * that superseded this retirement; null while the hold is open. */
  readonly holdReleasedBy: string | null;
  readonly holdReleasedAt: string | null;
  /** The required work revision this request was composed with (owner
   * rule 4): its delivery carries it as the service-bound acknowledgement.
   * null = accepted before work revisions existed. */
  readonly workRevision: number | null;
  /** NULL remains legacy/unprovable, never inferred from current authority. */
  readonly requestKind: 'directive' | 'rebrief' | null;
  readonly sourceContext: { readonly ruleId?: string; readonly sourceRoundId?: string; readonly source?: string } | null;
  readonly authorityEpoch: number | null;
  readonly contractSha256: string | null;
  readonly contractSnapshot: string | null;
  readonly dispatchStartedAt: string | null;
  readonly nativeTarget: { readonly agentId: string; readonly sessionFile: string } | null;
  readonly nativeBinding: DirectiveNativeBinding | null;
  /** A claimed checkpoint is never reissued by clock/lease expiry. */
  readonly recoveryCheckpoint: string | null;
  readonly recoveryDecision: { readonly fingerprint: string; readonly successorId: string | null; readonly eventSeq: number } | null;
}

/** One open (or released) continuation hold created by a retirement or an
 * owner abandonment. The presence of an unreleased hold fences lane
 * automation (review arming, digest offers) until a fresh directive/re-brief
 * request is accepted; an abandonment hold only by one the owner accepts
 * (or binning). `retiredAt`/`retiredBy`/`reason` are when, by whom and why
 * control closed, whichever `kind` closed it. `requestId` is the marker id
 * of an abandoned re-brief generation. */
export interface DirectiveRecoveryHold {
  readonly kind: 'retired' | 'abandoned' | 'rebrief-abandoned';
  readonly jobId: string;
  readonly requestId: string;
  readonly admissionClass: DirectiveAdmissionClass;
  readonly retiredAt: string;
  readonly retiredBy: string;
  readonly reason: string;
  readonly releasedBy: string | null;
  readonly releasedAt: string | null;
}

/** The state a reader names: an owner abandonment is stored `failed` but is
 * never no-effect proof, so it reads `abandoned`. */
export function directiveStateName(record: Pick<DirectiveRequestRecord, 'state' | 'abandonedAt'>): string {
  return record.abandonedAt === null ? record.state : 'abandoned';
}

/** The kind of a request's recovery card: `silas.directive-unreconciled.<request>`. */
export const DIRECTIVE_RECOVERY_CARD_PREFIX = 'silas.directive-unreconciled.';

/** The first line of the reconsider-driven recovery card (#523): which
 * request and which debt generation it raises. Resolving the card is the
 * answer for exactly this identity; the reason text below it may change
 * without being a new incident. */
export function directiveRecoveryIdentityLine(requestId: string, generation: number): string {
  return `incident: ${requestId} generation ${generation}`;
}

/** A recovery card's identity line, or null when its detail does not start
 * with one for the request its kind names (a card written before the line
 * existed, another producer's card, or a line naming another request). The
 * request id is matched whole, so one that holds a newline still reads. */
export function directiveRecoveryCardIdentity(card: { readonly kind: string; readonly detail: string | null }): string | null {
  if (!card.kind.startsWith(DIRECTIVE_RECOVERY_CARD_PREFIX) || card.detail === null) return null;
  const prefix = `incident: ${card.kind.slice(DIRECTIVE_RECOVERY_CARD_PREFIX.length)} generation `;
  if (!card.detail.startsWith(prefix)) return null;
  const generation = /^\d+(?=\n|$)/u.exec(card.detail.slice(prefix.length));
  return generation === null ? null : `${prefix}${generation[0]}`;
}

/** Producer-custody uncertainty a supervisor or ledger reports: a producer
 * whose cessation is unproven, never one known to run. Owner abandonment may
 * close a request over these (it clears none of them). Every other blocker
 * names a producer that is live or about to run. */
export const RESTART_CLEANUP_UNCONFIRMED = 'restart cleanup unconfirmed:';
export const UNPROVEN_DIRECTIVE_CESSATION = 'unproven directive producer cessation:';
export function isProducerCustodyUncertainty(blocker: string): boolean {
  return blocker.startsWith(RESTART_CLEANUP_UNCONFIRMED) || blocker.startsWith(UNPROVEN_DIRECTIVE_CESSATION);
}
