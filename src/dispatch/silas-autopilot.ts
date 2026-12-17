/**
 * Silas autopilot (issue #243) — the unambiguous rule families executed in
 * plain code, BEFORE any LLM wake.
 *
 * Every family reads the freshly computed digest and RE-READS the ownership
 * fences immediately before acting — live directives, pending re-briefs,
 * in-flight verification, directive-recovery holds and decision-memory
 * holds (#218) — then calls the SAME service functions the matching HTTP
 * endpoint composes, never HTTP. Each action's receipt carries `rule_id`
 * and `source: 'silas-autopilot'`.
 *
 * Decision-memory holds (#218): the publish boundary does NOT apply them;
 * this module asks the coverage query itself for each row (see
 * {@link decisionHold}). The signal is the mailbox incident vocabulary
 * where one is established (`pr-conflict`, `verification-failure`); every
 * other family uses its own landed rule id as the signal — the deliberate
 * mapping for families whose vocabulary the mailbox does not name.
 *
 * Posture (on and enforcing as an opt-out, owner ruling 2026-11-29):
 *  - `enabled` is the master switch, true unless the config says false. When
 *    it is false nothing is recorded and nothing is called.
 *  - every family's mode is its own `[silas.autopilot.rules]` entry, else
 *    its built-in mode (only `verification-repair` has one: `off`), else the
 *    owner-wide `default_mode` (default `enforce`, issue #443). `dry-run`
 *    records a `silas.autopilot-decision` event naming the call it WOULD
 *    make, and no call is made. `enforce` performs exactly one call. `off`
 *    does neither.
 *  - a pass runs on every trigger, so a call that did not finish its work is
 *    not made again on every pass: a paused release waits for its card, and
 *    a call that threw, a deferred review and a failed directive or re-brief
 *    wait for job news or an hour ({@link RefusedCalls}).
 *  - a REFUSAL is not a decision: the family declines (the case is not
 *    unambiguous), records nothing that #214 could read as agreement, and
 *    leaves the row to LLM Silas. Refusals are logged and counted.
 *
 * Deterministic ambiguity boundaries, stated once so a reviewer can hold
 * the code to them:
 *  - a verdict row fires ONE family, chosen by the rung its recurring
 *    blockers uniformly name. A row whose blockers disagree is a judgment
 *    about which correction to make now, and stays with LLM Silas.
 *  - `verdict-rung-directive` requires title, location and recommended fix
 *    on every blocker: a templated bullet never invents one.
 *  - `verdict-rung-escalate` is not an autopilot family at all.
 */
import { createHash } from 'node:crypto';
import { SILAS_AUTOPILOT_BUILT_IN_MODES, type SilasAutopilotConfig, type SilasAutopilotRuleMode } from '../config.js';
import type { LedgerApi } from '../ledger/api.js';
import { LIVE_DIRECTIVE_STATES, liveDirectiveConflictMessage } from '../ledger/directives.js';
import { BRANCH_STATE_EVENT, type RepoRef } from './github-poll.js';
import { pendingWorkRevision } from './branch-idle.js';
import { assessGitLabConflict, canonicalGitLabMrUrl, type GitLabConflictBinding } from './gitlab-conflict.js';
import { parseGitLabMrLink } from './review-path.js';
import { isCommitId } from '../onboarding/proof-record.js';
import type { WorktreeListPort } from './silas-driver.js';
import type { LogLevel } from '../logger.js';
import { MAX_RELEASES_PER_PASS, RELEASE_RETRY_MS } from '../maintenance/disk.js';
import { ANSWER_KINDS } from '../worktrees/slimming.js';
import { sweepPausedKind } from '../worktrees/sweep-card.js';
import { durableSweepAckHold, durableSweepAckHoldWhileTreeStands, laneTreeStands } from '../worktrees/release-protection.js';
import { AUTOPILOT_DECISION_EVENT, AUTOPILOT_SOURCE, SILAS_AUTOPILOT_RULE_IDS, type SilasAutopilotRuleId } from './silas-rules.js';
import type { PreservationReference } from './silas-preservation-reference.js';
import {
  deliveredTargetSha,
  type ConflictingPrRow,
  type DeliveredWithoutPrRow,
  type DigestRecurringBlocker,
  type PrWithoutReviewRow,
  type ReleaseEligibleRow,
  type SilasOpsDigest,
  type VerdictAwaitingDirectiveRow,
  type VerificationFailureRow,
} from './silas-driver.js';

export { AUTOPILOT_DECISION_EVENT, AUTOPILOT_SOURCE };

/** #680 M1: the once-per-stop marker of a policy-stopped lane's escalation. */
export const POLICY_STOPPED_LANE_EVENT = 'silas.autopilot-policy-stopped-lane';

/** The families that send the lane's implementer work: a lane under an open
 * provider policy stop is terminal for each of them. */
const WRITER_FAMILIES: ReadonlySet<SilasAutopilotRuleId> = new Set<SilasAutopilotRuleId>([
  'verdict-rung-directive', 'verdict-rung-rebrief', 'verification-repair', 'pr-conflict-rebase',
]);

/** Bound on the rows one family PLANS per pass (decisions + refusals): the
 * pass runs inside the driver's deterministic hook and must stay bounded.
 * It is applied BEFORE the planner runs, so a surplus row never spends a
 * planner side effect (the delivered-pr-register provider lookup) just to be
 * dropped. A skipped row is left for LLM Silas exactly as a refusal is. */
const MAX_ROWS_PER_FAMILY = 20;

/** One open pull request as the PR-registration family consumes it. */
export interface AutopilotPull {
  readonly number: number;
  readonly url: string;
}

/** Only these fixed classifications may cross the lookup boundary: no
 * provider payload, command output or exception text is failure evidence.
 * The `glab-*` reasons name why the user's glab CLI cannot read GitLab for
 * the origin host (GitLab discovery uses that login, never a token). */
export const PR_LOOKUP_FAILURE_REASONS = [
  'read-failed', 'auth', 'permission', 'not-found', 'rate-limit', 'timeout', 'invalid-response', 'incomplete',
  'glab-missing', 'glab-not-logged-in', 'glab-login-rejected', 'glab-missing-scope',
] as const;
export type PrLookupFailureReason = (typeof PR_LOOKUP_FAILURE_REASONS)[number];

/** Failures that speak for the whole origin host, not the one row: a rate
 * limit, a timeout (a hung or slow host) and every reason glab cannot read
 * for the host. After one, the pass asks that host nothing more, so it costs
 * one failure per pass instead of one per row. A missing glab speaks for
 * every GitLab host. */
export const HOST_WIDE_LOOKUP_FAILURES: ReadonlySet<PrLookupFailureReason> = new Set<PrLookupFailureReason>([
  'rate-limit', 'timeout', 'glab-missing', 'glab-not-logged-in', 'glab-login-rejected', 'glab-missing-scope',
]);

/** What the owner does about a glab reason; fixed text, never glab's own. */
const GLAB_REMEDIES: Readonly<Partial<Record<PrLookupFailureReason, string>>> = {
  'glab-missing': 'install the GitLab CLI (glab) for the service user, then run `glab auth login --hostname <origin host>`',
  'glab-not-logged-in': 'run `glab auth login --hostname <origin host>` as the service user',
  'glab-login-rejected': "glab's login was rejected: run `glab auth login --hostname <origin host>` again " +
    "(a GITLAB_TOKEN in the service environment overrides glab's login)",
  'glab-missing-scope': "glab's login lacks the read_api or api scope: run `glab auth login --hostname <origin host>` " +
    'with a read_api or api token',
};

/** Private proof carried to the registration guard, not a provider payload. */
export interface AutopilotOriginBinding {
  readonly repoPath: string;
  readonly repo: RepoRef;
}

export type AutopilotPrLookup =
  | { readonly kind: 'found'; readonly pulls: readonly AutopilotPull[]; readonly origin?: AutopilotOriginBinding }
  | { readonly kind: 'refused'; readonly reason: 'unresolved-origin' | 'unsupported-origin' | 'changed-origin' }
  /** A host-wide failure earlier in this pass: the host was not asked. */
  | { readonly kind: 'refused'; readonly reason: 'skipped-origin'; readonly skippedFor: PrLookupFailureReason }
  | { readonly kind: 'failed'; readonly provider: 'github' | 'gitlab'; readonly reason: PrLookupFailureReason;
      /** Set only for a host-wide reason: the ephemeral key of the host (or
       * of every GitLab host) to skip for the rest of the pass. Never
       * included in logs or persisted health. */
      readonly skipKey?: string };

/** A review request that recorded a deferral instead of arming a round. */
export type ReviewTriggerOutcome = 'deferred';

/**
 * The service seam. Each method performs the SAME call sequence over the
 * same service functions the matching HTTP endpoint uses — never HTTP. A
 * throw is a failed action: the row stays for LLM Silas and no receipt is
 * claimed.
 */
export interface SilasAutopilotOps {
  /** Read the lane origin's provider for changes on the delivered branch.
   * An unsupported origin is a refusal; an incomplete provider read is a
   * classified failure, never an empty or successful result. */
  readonly listOpenPrsForHead: (input: {
    readonly repoPath: string;
    readonly branch: string;
    /** Host keys that failed host-wide earlier in this pass, with the
     * reason; other hosts still run. */
    readonly skippedHosts?: ReadonlyMap<string, PrLookupFailureReason>;
  }) => Promise<AutopilotPrLookup>;
  /** The function `POST /api/dispatch/pr` calls. `hold` carries the row's
   * #218 coverage identity so the mutation boundary re-proves it after every
   * awaited seam (issue #243 R2-H1/H5). */
  readonly registerPr: (input: {
    readonly jobId: string;
    readonly url: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly hold?: DecisionHoldTriple;
    readonly origin?: AutopilotOriginBinding;
    readonly deliveredSeq?: number | null;
  }) => Promise<void>;
  /** The function `POST /api/dispatch/review` calls; it answers `deferred`
   * when it recorded a deferral and armed no round. `targetRef`/
   * `boundDeliveredSha` bind the reviewed head to the sha the green proved
   * (issue #187); the clean-abort re-arm derives the same binding from its
   * source round. `hold` carries the row's family/basis coverage identity so
   * the admission boundary re-proves it after awaited seams (F-H2). */
  readonly triggerReview: (input: {
    readonly jobId: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly sourceRoundId?: string;
    readonly targetRef?: string;
    readonly boundDeliveredSha?: string;
    readonly hold?: DecisionHoldTriple;
  }) => Promise<ReviewTriggerOutcome | void>;
  /** The function `POST /api/silas/directive` calls. `hold` carries the
   * row's family/basis coverage identity for the final admission boundary
   * (issue #243 F-H2). */
  readonly sendDirective: (input: {
    readonly jobId: string;
    readonly directive: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly blockerFingerprint?: string;
    readonly sourceRoundId?: string;
    /** Exact GitLab MR link from the offered row, re-proved at intent. */
    readonly conflictPrUrl?: string;
    readonly hold?: DecisionHoldTriple;
  }) => Promise<void>;
  /** The function `POST /api/silas/rebrief` calls. `hold` carries the row's
   * family/basis coverage identity for the final admission boundary. */
  readonly sendRebrief: (input: {
    readonly jobId: string;
    readonly note: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly sourceRoundId: string;
    readonly hold?: DecisionHoldTriple;
  }) => Promise<void>;
  /** The function `POST /api/dispatch/release` calls for a sweep-ack.
   * `hold` carries the row's #218 coverage identity for the final mutation
   * boundary (issue #243 R2-H1). `preservationReference` (issue #243 F-H1) is
   * the EXPLICIT optional caller-supplied selector for retained evidence: it
   * is resolved read-only before any release effect and never grants release
   * by itself. */
  readonly releaseLane: (input: {
    readonly jobId: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly hold?: DecisionHoldTriple;
    readonly preservationReference?: PreservationReference;
  }) => Promise<void>;
  /** #680 M1: raise one action-required card for a lane under an open
   * provider policy stop (idempotent per stop): the stop and its exit, bin
   * the job and dispatch fresh work. */
  readonly escalatePolicyStoppedLane: (input: {
    readonly jobId: string;
    readonly agentId: string;
    readonly stopSeq: number;
    readonly ruleId: SilasAutopilotRuleId;
  }) => void;
}

/** The ledger surface the families read and receipt through. */
export type AutopilotLedger = Pick<
  LedgerApi,
  | 'appendCustomEvent'
  | 'getJob'
  | 'getRound'
  | 'latestJobEvent'
  | 'getDirective'
  | 'listJobEventsByKinds'
  | 'latestJobEventByPayloadField'
  | 'listPendingRebriefs'
  | 'listPendingDirectives'
  | 'hasOpenDirectiveRecoveryHold'
  | 'hasUnsettledVerificationRun'
  | 'openPolicyStop'
  | 'workRevisionState'
  | 'correctiveVerificationDebt'
  | 'coveringDecision'
  | 'findDurableSweepAckDecision'
  | 'listWorktrees'
  | 'getNotification'
>;

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/** One family's resolved setting for this pass: an explicit per-family
 * entry wins, then the family's built-in mode if it has one
 * ({@link SILAS_AUTOPILOT_BUILT_IN_MODES}), then the owner-wide
 * `default_mode`, which is `enforce` unless the config says otherwise (issue
 * #443). The kill switch is enforced by the caller, not here. */
export function autopilotRuleMode(
  config: SilasAutopilotConfig,
  ruleId: SilasAutopilotRuleId,
): SilasAutopilotRuleMode {
  return config.rules[ruleId] ?? SILAS_AUTOPILOT_BUILT_IN_MODES[ruleId] ?? config.defaultMode;
}

/** True while the job's lane is paused and the owner has not answered the
 * card of that pause (#486: one card per pause). A paused lane with no pause
 * or card on record counts as unanswered. */
function pauseAwaitsAnswer(ledger: AutopilotLedger, jobId: string): boolean {
  const lane = ledger.listWorktrees({ jobId })
    .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
  if (lane?.status !== 'paused') return false;
  const pause = ledger.latestJobEventByPayloadField(jobId, 'worktree.paused', 'id', lane.id);
  const pauseId = (pause?.payload as { readonly pause_id?: unknown } | undefined)?.pause_id;
  if (typeof pauseId !== 'string') return true;
  const card = ledger.getNotification(sweepPausedKind(lane.id, pauseId));
  return card === null || card.decidedOption === null;
}

/** The seq of the job's newest event that could change a failed release. */
function jobNewsMark(ledger: AutopilotLedger, jobId: string): number {
  return ledger.listJobEventsByKinds(jobId, ANSWER_KINDS, { limit: 1 })[0]?.seq ?? 0;
}

/** The digest row a call answers. A family has one row a job, except
 * verification repair, which has one for each failed scope. */
export interface AutopilotRowKey {
  readonly ruleId: SilasAutopilotRuleId;
  readonly jobId: string;
  readonly scope?: string;
}

const rowId = (row: AutopilotRowKey): string => JSON.stringify([row.ruleId, row.jobId, row.scope ?? '']);

/** Calls that did not finish their work (one that threw, or a review that
 * was deferred), so the same call is not made again on every pass: the disk
 * budget's rule (#427). It is made again once the job has news
 * ({@link ANSWER_KINDS}) or {@link RELEASE_RETRY_MS} later. A different call
 * for the same row is not held. A row's entry is dropped when a call for it
 * finishes without being deferred, or when its wait is found to be over. Kept
 * in memory, so a restart tries once more. */
export class RefusedCalls {
  private readonly refused = new Map<string, { readonly call: string; readonly mark: number; readonly at: number }>();
  readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  remember(ledger: AutopilotLedger, row: AutopilotRowKey, call: string): void {
    this.refused.set(rowId(row), { call, mark: jobNewsMark(ledger, row.jobId), at: this.now() });
  }

  finished(row: AutopilotRowKey): void {
    this.refused.delete(rowId(row));
  }

  /** Why this call still waits, or null when it may be made. */
  waiting(ledger: AutopilotLedger, row: AutopilotRowKey, call: string): string | null {
    const refusal = this.refused.get(rowId(row));
    if (refusal === undefined || refusal.call !== call) return null;
    if (jobNewsMark(ledger, row.jobId) !== refusal.mark || this.now() - refusal.at >= RELEASE_RETRY_MS) {
      this.finished(row);
      return null;
    }
    return `this call did not finish at ${new Date(refusal.at).toISOString()} — made again once the job has news, or after an hour`;
  }
}

/** The families whose request can end `failed` after the call returned, and
 * the stored payload fields that name the row a request answered. The
 * conflict family keeps its own cutoff ({@link failedDirectivesForFingerprint}). */
const FAILED_REQUEST_IDENTITY: Readonly<Partial<Record<SilasAutopilotRuleId, readonly { readonly field: string; readonly from: string }[]>>> = {
  'verdict-rung-directive': [{ field: 'blocker_fingerprint', from: 'blocker_fingerprint' }],
  'verification-repair': [{ field: 'blocker_fingerprint', from: 'blocker_fingerprint' }],
  'verdict-rung-rebrief': [{ field: 'source_round_id', from: 'source_round_id' }],
};

/** Why a directive or re-brief waits because the last one sent for this row
 * ended `failed`, or null. The failure lands after the call returned, so the
 * pace of a thrown call is read from the ledger: sent again once the job has
 * news after the failure, or {@link RELEASE_RETRY_MS} after it. */
function waitAfterFailedRequest(
  ledger: AutopilotLedger,
  ruleId: SilasAutopilotRuleId,
  jobId: string,
  call: AutopilotCall,
  now: number,
): string | null {
  const identity = FAILED_REQUEST_IDENTITY[ruleId];
  if (identity === undefined) return null;
  const rebrief = ruleId === 'verdict-rung-rebrief';
  let newest: { readonly requestId: string; readonly updatedAt: string } | null = null;
  const pageSize = 1000;
  let cursor: string | undefined;
  for (;;) {
    const page = ledger.listPendingDirectives({
      jobId, states: ['failed'], limit: pageSize, ...(cursor === undefined ? {} : { cursor }),
    });
    for (const record of page) {
      let stored: Record<string, unknown>;
      try {
        stored = JSON.parse(record.payload) as Record<string, unknown>;
      } catch {
        continue; // A malformed durable payload names no row.
      }
      if ((stored['request_kind'] === 'rebrief') !== rebrief) continue;
      if (!identity.every(({ field, from }) => stored[field] === call.wouldCall[from])) continue;
      if (newest === null || record.updatedAt > newest.updatedAt) newest = record;
    }
    const last: string | undefined = page[page.length - 1]?.requestId;
    if (page.length < pageSize || last === undefined || last === cursor) break;
    cursor = last;
  }
  if (newest === null || now - Date.parse(newest.updatedAt) >= RELEASE_RETRY_MS) return null;
  const failure = ledger.latestJobEventByPayloadField(jobId, 'silas.directive-failed', 'request_id', newest.requestId);
  if (failure !== null && jobNewsMark(ledger, jobId) > failure.seq) return null;
  return `its request ${newest.requestId} failed — sent again once the job has news, or an hour after the failure`;
}

/** A call the family would make (recorded verbatim in the decision event,
 * then performed by {@link performCall} in enforce mode — the decision and
 * the call can never carry different bodies). */
interface AutopilotCall {
  readonly action: string;
  readonly wouldCall: Record<string, unknown>;
  /** Private registration guards; neither is a service request body field. */
  readonly origin?: AutopilotOriginBinding;
  readonly deliveredSeq?: number | null;
}

type Verdict =
  | { readonly kind: 'act'; readonly call: AutopilotCall }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'lookup-failed'; readonly provider: 'github' | 'gitlab'; readonly reason: PrLookupFailureReason; readonly skipKey?: string };

const refuse = (reason: string): Verdict => ({ kind: 'refuse', reason });
const act = (action: string, wouldCall: Record<string, unknown>): Verdict => ({ kind: 'act', call: { action, wouldCall } });

/** Rung agreement: the rung EVERY blocker of the row names, or null when
 * they disagree (a judgment call, left to LLM Silas). */
function uniformAdvice(blockers: readonly DigestRecurringBlocker[]): string | null {
  const first = blockers[0];
  if (first === undefined) return null;
  return blockers.every((blocker) => blocker.advice === first.advice) ? first.advice : null;
}

// ------------------------------------------------------------------
// Templates (one per code action; deterministic text, no model)
// ------------------------------------------------------------------

export function renderBlockerDirective(row: VerdictAwaitingDirectiveRow): string {
  return [
    `Fix directive for job ${row.jobId} — Perkins round ${row.roundId} returned changes-requested.`,
    '',
    'Resolve every blocker below in your own worktree, then verify and push normally:',
    '',
    ...row.recurringBlockers.flatMap((blocker) => [
      `- ${blocker.title} (${blocker.location})`,
      `  Recommended fix: ${blocker.recommendedFix ?? ''}`,
    ]),
    '',
    'Push the repair on the same branch; the re-review arms when your delivery lands.',
    `Do not widen scope beyond these ${row.recurringBlockers.length} blocker(s).`,
  ].join('\n');
}

export function renderVerificationRepairDirective(row: VerificationFailureRow): string {
  return [
    `Verification repair for job ${row.jobId}: the newest ${row.scope ?? ''} verification run FAILED.`,
    '',
    `Recorded failure: ${row.detail}`,
    `Run: ${row.runId ?? 'unknown'}${row.head === null ? '' : ` at head ${row.head}`}`,
    '',
    'Repair the real cause in your own worktree — never weaken the gate, and never',
    're-run an unchanged head merely to recover logs. When the repair is pushed,',
    'submit a NEW verification at the repaired head with a new request id through',
    'the shipped capture helper.',
  ].join('\n');
}

export function renderConflictDirective(row: ConflictingPrRow): string {
  return [
    `Conflict integration for job ${row.jobId}${row.prUrl === null ? '' : ` (${row.prUrl})`}: the open PR head is dirty against its base.`,
    '',
    'Merge the PR base into your task branch and resolve the conflicts in your own',
    "worktree: keep the base's established changes and the agreed feature, record",
    'the actual input SHAs, then verify and push normally — never rebase, reset or',
    'force-push, and never move a head under an active review freeze.',
    'Do not change the agreed scope or merge the PR.',
  ].join('\n');
}

export function renderRebriefNote(row: VerdictAwaitingDirectiveRow): string {
  return [
    `Fresh worker needed for job ${row.jobId}: the same blocker(s) recurred across`,
    `consecutive Perkins rounds (round ${row.roundId}, rung: rebrief) — the current`,
    'worker is not converging on them. Start from the effective contract and treat',
    'each blocker as unsolved:',
    '',
    ...row.recurringBlockers.map((blocker) => `- ${blocker.title} (${blocker.location})`),
    '',
    'Do what the previous worker did not: read each blocker in the round report and',
    'change the approach rather than repeating it.',
  ].join('\n');
}

// ------------------------------------------------------------------
// Per-family planning (pure: digest row + ledger reads → verdict)
// ------------------------------------------------------------------

/** One row's #218 coverage identity: the signal family it raises and the
 * basis fingerprint the decision must have been made against. Exported so
 * the ops mutation boundary can re-prove the SAME identity after its
 * awaited seams (issue #243 R2-H1/H5). */
export interface DecisionHoldTriple {
  readonly signal: string;
  readonly basis: string;
}

/** The coverage triple `sweep-ack` raises. The released lane's identity is
 * its terminal status, so a basis-specific hold on that state defers the
 * release (an any-basis hold defers regardless). */
export function sweepAckHold(job: { readonly status: string }): DecisionHoldTriple {
  return { signal: 'sweep-ack', basis: `status:${job.status}` };
}

/** The coverage triple `delivered-pr-register` raises: the delivered head
 * the registration would link. Derived from the ledger alone so the planner
 * and the ops mutation boundary always agree on the identity. */
export function deliveredPrRegisterHold(ledger: AutopilotLedger, jobId: string): DecisionHoldTriple {
  const delivered = ledger.latestJobEvent(jobId, 'job.delivered');
  const sha = delivered === null ? null : deliveredTargetSha(delivered);
  return { signal: 'delivered-pr-register', basis: `delivered:${sha ?? 'none'}` };
}

/** The #218 coverage query for one row (issue #218): does an active decision
 * hold actually cover this row's (subject, signal, basis)? The subject is
 * always the job — the mailbox vocabulary. A malformed decision row fails
 * loud at the ledger boundary and the caller treats the read as UNCOVERED
 * only when the query itself refused; a clean miss is simply uncovered. */
export function decisionHold(ledger: AutopilotLedger, jobId: string, triple: DecisionHoldTriple): string | null {
  const decision = ledger.coveringDecision({ subject: `job:${jobId}`, signal: triple.signal, basis: triple.basis });
  return decision === null ? null : `an active decision (${decision.id}) covers ${triple.signal}`;
}

/** Fences re-read IMMEDIATELY before acting: the digest applied them at its
 * publish boundary, and a moment has passed since. Uncertain ownership
 * fails closed — the row stays for LLM Silas. `hold` is the row's #218
 * coverage triple (absent when the family raises no signal). */
export function fencesHold(ledger: AutopilotLedger, jobId: string, hold?: DecisionHoldTriple, ownedRequestId?: string): string | null {
  const job = ledger.getJob(jobId);
  if (job === null) return 'job not found';
  if (job.status === 'merged' || job.status === 'done' || job.status === 'binned') {
    return `job is ${job.status}`;
  }
  if (ledger.listPendingRebriefs({ jobId }).length > 0) return 'a re-brief request is unresolved on this lane';
  if (ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).some((row) => row.requestId !== ownedRequestId)) {
    return 'a live directive owns this lane';
  }
  if (ledger.hasOpenDirectiveRecoveryHold(jobId)) return 'an open directive-recovery hold owns this lane';
  if (hold !== undefined) {
    const covered = decisionHold(ledger, jobId, hold);
    if (covered !== null) return covered;
  }
  return null;
}

/** The review-eligibility statuses (`reviewEligibleStatus`). Exported so
 * the ops mutation boundary can re-prove eligibility after its seams. */
export function reviewEligible(ledger: AutopilotLedger, jobId: string): string | null {
  const job = ledger.getJob(jobId);
  if (job === null) return 'job not found';
  if (job.status !== 'working' && job.status !== 'delivered' && job.status !== 'in-review') {
    return `job is ${job.status} — no review is offered on this status`;
  }
  return null;
}

/** The digest withholds PR offers while the delivered revision is stale or
 * corrective verification is owed. Re-prove both after awaited discovery. */
export function deliveredRevisionFence(ledger: AutopilotLedger, jobId: string): string | null {
  const job = ledger.getJob(jobId);
  if (job === null) return 'job not found';
  if (pendingWorkRevision(ledger, job) !== null) return 'a material correction makes this delivery outdated';
  if (ledger.correctiveVerificationDebt(jobId) !== null) return 'corrective verification is owed on this delivery';
  return null;
}

/** The `hold_signal`/`hold_basis` pair a planner carries on its decision so
 * the ops admission boundary can re-prove the SAME family/basis coverage
 * after its awaited seams (issue #243 F-H2). */
function holdFields(hold: DecisionHoldTriple): { readonly hold_signal: string; readonly hold_basis: string } {
  return { hold_signal: hold.signal, hold_basis: hold.basis };
}

/** `verdict-rung-directive`: structured blockers → templated directive. */
function planVerdictDirective(row: VerdictAwaitingDirectiveRow, ledger: AutopilotLedger): Verdict {
  const hold: DecisionHoldTriple = { signal: 'verdict-rung-directive', basis: `verdict:${row.roundId}` };
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  for (const blocker of row.recurringBlockers) {
    if (blocker.title.trim() === '' || blocker.location.trim() === '') {
      return refuse(`blocker "${blocker.fingerprint}" lacks a title or location`);
    }
    if (blocker.recommendedFix === undefined || blocker.recommendedFix.trim() === '') {
      return refuse(`blocker "${blocker.fingerprint}" carries no recommended fix`);
    }
  }
  return act('send-directive', {
    endpoint: 'POST /api/silas/directive',
    job_id: row.jobId,
    rule_id: 'verdict-rung-directive',
    source_round_id: row.roundId,
    // The digest row's stable verdict identity, so #214's dedup and the
    // receipt's audit key match the way pr-conflict:<head> and
    // verification-failure:<scope>@<run> do (issue #243 family table).
    blocker_fingerprint: `verdict:${row.roundId}`,
    blocker_count: row.recurringBlockers.length,
    directive: renderBlockerDirective(row),
    ...holdFields(hold),
  });
}

/** `verdict-rung-rebrief`: the ladder's fresh-worker rung. */
function planVerdictRebrief(row: VerdictAwaitingDirectiveRow, ledger: AutopilotLedger): Verdict {
  const hold: DecisionHoldTriple = { signal: 'verdict-rung-rebrief', basis: `verdict:${row.roundId}` };
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  if (row.recurringBlockers.length === 0) return refuse('the verdict row carries no structured blocker to re-brief against');
  return act('send-rebrief', {
    endpoint: 'POST /api/silas/rebrief',
    job_id: row.jobId,
    rule_id: 'verdict-rung-rebrief',
    source_round_id: row.roundId,
    blocker_count: row.recurringBlockers.length,
    note: renderRebriefNote(row),
    ...holdFields(hold),
  });
}

/** `verification-repair`: the exact failed verification debt. */
function planVerificationRepair(row: VerificationFailureRow, ledger: AutopilotLedger): Verdict {
  const hold: DecisionHoldTriple = {
    signal: 'verification-failure',
    basis: `verification-failure:${row.scope ?? ''}@${row.runId ?? ''}`,
  };
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  // The #117 deferral: a null scope cannot be named, and the digest retires
  // the debt only on the EXACT fingerprint — an unscoped rung would re-fire
  // every pass. A null run id has the same problem.
  if (row.scope === null || row.scope.trim() === '') return refuse('the failure has no scope to name');
  if (row.runId === null || row.runId.trim() === '') return refuse('the failure has no run id to fingerprint');
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  return act('send-directive', {
    endpoint: 'POST /api/silas/directive',
    job_id: row.jobId,
    rule_id: 'verification-repair',
    blocker_fingerprint: `verification-failure:${row.scope}@${row.runId}`,
    directive: renderVerificationRepairDirective(row),
    ...holdFields(hold),
  });
}

/** Count the durable directive requests that reached `failed` while carrying
 * this exact blocker fingerprint (issue #243 R2-H6). Counting the durable
 * requests — not `silas.directive-sent` receipts — includes failures that
 * never earned a sent receipt (a refused supersession or positive
 * no-delivery proof recorded `silas.directive-failed` alone).
 *
 * The ledger sorts/caps by request id and exposes a cursor: the history is
 * PAGED to exhaustion (issue #243 F-M3) so two matching failures behind more
 * than one page of earlier-sorting unrelated failures still stop the cutoff.
 * The scan stops early once the two-match threshold is reached. An owner
 * abandonment is stored failed but its outcome is unknown: it may have done
 * the work, so it is never a spent attempt that licenses another one —
 * `abandoned` names it and the caller sends nothing more. */
function failedDirectivesForFingerprint(ledger: AutopilotLedger, jobId: string, fingerprint: string, binding?: GitLabConflictBinding): { readonly failed: number; readonly abandoned: string | null } {
  const pageSize = 1000;
  let matches = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = ledger.listPendingDirectives({
      jobId,
      states: ['failed'],
      limit: pageSize,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const record of page) {
      try {
        const parsed = JSON.parse(record.payload) as { blocker_fingerprint?: unknown; gitlab_conflict?: GitLabConflictBinding };
        if (parsed.blocker_fingerprint !== fingerprint) continue;
        // An ambiguous legacy request or a different MR/episode is not
        // authority to exhaust this GitLab conflict. GitHub retains its
        // original fingerprint-only cutoff.
        if (binding !== undefined && (parsed.gitlab_conflict?.prUrl !== binding.prUrl ||
            parsed.gitlab_conflict.episodeStartSeq !== binding.episodeStartSeq)) continue;
        if (record.abandonedAt !== null) return { failed: matches, abandoned: record.requestId };
        matches += 1;
      } catch {
        // A malformed durable payload can never match a fingerprint.
      }
    }
    if (matches >= 2) return { failed: matches, abandoned: null };
    if (page.length < pageSize) return { failed: matches, abandoned: null };
    const last: string | undefined = page[page.length - 1]?.requestId;
    if (last === undefined || last === cursor) return { failed: matches, abandoned: null };
    cursor = last;
  }
}

/** The newest CI observation bound to the lane (issue #243 F-M2). The
 * NEWEST observation governs — a historical green must never survive a
 * newer failed/pending/malformed observation. Returns `malformed: true`
 * when the newest CI-bearing event carries no usable sha/status (an
 * unknown or malformed observation never falls back to an older green).
 * `repo`/`pr` ride along for the caller's repository/PR binding check. */
export interface CiObservation {
  readonly malformed: boolean;
  readonly sha: string | null;
  readonly status: string | null;
  readonly repo: string | null;
  readonly pr: number | null;
}

export function latestCiObservation(ledger: AutopilotLedger, jobId: string): CiObservation | null {
  const signalString = (payload: unknown, key: string): string | null => {
    if (payload === null || typeof payload !== 'object') return null;
    const value = (payload as Record<string, unknown>)[key];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  const signalPr = (payload: unknown): number | null => {
    if (payload === null || typeof payload !== 'object') return null;
    const pr = (payload as { pr?: unknown }).pr;
    return typeof pr === 'number' && Number.isFinite(pr) ? pr : null;
  };
  const malformedObservation = (): CiObservation => ({ malformed: true, sha: null, status: null, repo: null, pr: null });
  const entries: { readonly seq: number; readonly kind: 'green' | 'failed' | 'branch'; readonly payload: unknown }[] = [];
  const green = ledger.latestJobEvent(jobId, 'github.ci-green');
  if (green !== null) entries.push({ seq: green.seq, kind: 'green', payload: green.payload });
  const failed = ledger.latestJobEvent(jobId, 'github.ci-failed');
  if (failed !== null) entries.push({ seq: failed.seq, kind: 'failed', payload: failed.payload });
  const branch = ledger.latestJobEvent(jobId, BRANCH_STATE_EVENT);
  if (branch !== null) entries.push({ seq: branch.seq, kind: 'branch', payload: branch.payload });
  if (entries.length === 0) return null;
  const newest = entries.reduce((best, current) => (current.seq > best.seq ? current : best));
  if (newest.kind === 'green' || newest.kind === 'failed') {
    const sha = signalString(newest.payload, 'sha');
    if (sha === null) return malformedObservation();
    return {
      malformed: false,
      sha,
      status: newest.kind === 'green' ? 'green' : 'failed',
      repo: signalString(newest.payload, 'repo'),
      pr: signalPr(newest.payload),
    };
  }
  const payload = newest.payload;
  const ci = payload !== null && typeof payload === 'object' ? (payload as { ci?: unknown }).ci : undefined;
  if (ci === null || ci === undefined || typeof ci !== 'object') return malformedObservation();
  const sha = (ci as { sha?: unknown }).sha;
  const status = (ci as { status?: unknown }).status;
  if (typeof sha !== 'string' || sha === '' || typeof status !== 'string') return malformedObservation();
  const pr = payload !== null && typeof payload === 'object' ? (payload as { pr_number?: unknown }).pr_number : undefined;
  return {
    malformed: false,
    sha,
    status,
    repo: signalString(payload, 'repo'),
    pr: typeof pr === 'number' && Number.isFinite(pr) ? pr : null,
  };
}

/** Why a GitLab conflict ask was refused. `invalid_request`: the ask itself
 * is malformed (fix it, do not retry it as is). `lane_owned`: a live
 * directive owns the lane (named). `fenced`: another fence or the episode's
 * failure cutoff. `stale`: the offer is no longer the current proved
 * conflict (re-read the digest). */
export interface GitLabConflictRefusal {
  readonly kind: 'invalid_request' | 'lane_owned' | 'fenced' | 'stale';
  readonly message: string;
}

/** The same current proof decides both intent and post-wait admission. The
 * immutable returned binding travels with the request, not with its prompt.
 * Only a lane registered to a GitLab MR link, an ask naming one, or a request
 * accepted with a GitLab binding takes this path: every other link (GitHub,
 * including a suffixed or `http://` one) keeps the GitHub cursor. */
export function gitLabConflictIntent(input: {
  readonly ledger: LedgerApi;
  readonly worktrees: WorktreeListPort;
  readonly jobId: string;
  readonly fingerprint: string | undefined;
  readonly conflictPrUrl: string | undefined;
  /** An accepted request's own pre-prompt re-check: its id and the binding
   * it was accepted with (null when it was accepted without one). */
  readonly accepted?: { readonly requestId: string; readonly binding: GitLabConflictBinding | null };
  readonly now?: number;
}): { readonly refusal: GitLabConflictRefusal | null; readonly binding: GitLabConflictBinding | null } {
  const { ledger, jobId, accepted } = input;
  const refuse = (kind: GitLabConflictRefusal['kind'], message: string) => ({ refusal: { kind, message }, binding: null });
  const registered = ledger.getJob(jobId)?.prUrl ?? null;
  const registeredGitLab = registered !== null && parseGitLabMrLink(registered) !== null;
  const offeredGitLab = input.conflictPrUrl !== undefined && parseGitLabMrLink(input.conflictPrUrl) !== null;
  const acceptedBinding = accepted?.binding ?? null;
  if (!registeredGitLab && !offeredGitLab && acceptedBinding === null) return { refusal: null, binding: null };
  const fingerprint = input.fingerprint;
  const head = fingerprint?.startsWith('pr-conflict:') === true ? fingerprint.slice('pr-conflict:'.length) : null;
  if (fingerprint === undefined || head === null || !isCommitId(head)) {
    return refuse('invalid_request', 'blocker_fingerprint must be "pr-conflict:<head sha>" with the full 40- or 64-character ' +
      `lowercase head SHA from the conflictingPrs row; got ${fingerprint === undefined ? 'none' : JSON.stringify(fingerprint.slice(0, 100))}`);
  }
  if (input.conflictPrUrl === undefined) {
    return accepted === undefined
      ? refuse('invalid_request', `conflict_pr_url is required: job "${jobId}" is registered to a GitLab MR; ` +
        "copy the conflictingPrs row's exact prUrl into conflict_pr_url")
      : refuse('stale', `the request was accepted without a GitLab MR binding, but job "${jobId}" is now registered to a GitLab MR`);
  }
  const offered = canonicalGitLabMrUrl(input.conflictPrUrl);
  if (offered === null) {
    return refuse('invalid_request', "conflict_pr_url must be the conflictingPrs row's https GitLab MR link (.../-/merge_requests/<iid>)");
  }
  const live = ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).find((row) => row.requestId !== accepted?.requestId);
  if (live !== undefined) return refuse('lane_owned', liveDirectiveConflictMessage(jobId, live));
  const hold: DecisionHoldTriple = { signal: 'pr-conflict', basis: fingerprint };
  const fence = fencesHold(ledger, jobId, hold, accepted?.requestId);
  if (fence !== null) return refuse('fenced', fence);
  if (ledger.hasUnsettledVerificationRun(jobId)) return refuse('fenced', 'a verification run is in flight on this lane');
  const assessed = assessGitLabConflict({ ledger, worktrees: input.worktrees, jobId, now: input.now ?? Date.now(),
    ...(accepted === undefined ? {} : { accepted: { requestId: accepted.requestId, headSha: head } }) });
  const stale = (detail: string) => refuse('stale', `the GitLab conflict offer for ${offered} at head ${head.slice(0, 12)} is no longer current: ${detail}`);
  if (assessed.row === null) return stale(assessed.withheld);
  const current = assessed.row;
  if (offered !== current.prUrl) return stale(`job "${jobId}" is registered to ${current.prUrl}`);
  if (head !== current.headSha) return stale(`the MR head is now ${current.headSha.slice(0, 12)}`);
  if (acceptedBinding !== null && (acceptedBinding.prUrl !== current.prUrl || acceptedBinding.episodeStartSeq !== current.gitlabEpisodeStartSeq)) {
    return stale(`the request was accepted for ${acceptedBinding.prUrl} in the conflict episode starting at event ${acceptedBinding.episodeStartSeq}; ` +
      `the current episode starts at event ${current.gitlabEpisodeStartSeq}`);
  }
  const binding: GitLabConflictBinding = { prUrl: current.prUrl, episodeStartSeq: current.gitlabEpisodeStartSeq };
  const { failed, abandoned } = failedDirectivesForFingerprint(ledger, jobId, fingerprint, binding);
  if (abandoned !== null) return refuse('fenced', `conflict-integration directive ${abandoned} was abandoned with its outcome unknown`);
  if (failed >= 2) return refuse('fenced', `a conflict-integration directive for this episode already failed ${failed} times`);
  return { refusal: null, binding };
}

/** `pr-conflict-rebase`: ONE conflict-integration directive per head. */
function planConflictRebase(row: ConflictingPrRow, ledger: AutopilotLedger): Verdict {
  const fence = fencesHold(ledger, row.jobId, {
    signal: 'pr-conflict',
    basis: row.headSha === null ? 'pr-conflict:unknown' : `pr-conflict:${row.headSha}`,
  });
  if (fence !== null) return refuse(fence);
  // Issue #243 R2-H2: a verification admitted after digest publication is
  // not caught by writer or directive admission, so the conflict writer
  // re-reads verification ownership before naming its directive.
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  if (row.headSha === null || row.headSha.trim() === '') return refuse('the conflict row carries no head sha to fingerprint');
  const fingerprint = `pr-conflict:${row.headSha}`;
  const hold: DecisionHoldTriple = { signal: 'pr-conflict', basis: fingerprint };
  const binding = row.gitlabEpisodeStartSeq === undefined || row.prUrl === null ? undefined
    : { prUrl: row.prUrl, episodeStartSeq: row.gitlabEpisodeStartSeq };
  const { failed, abandoned } = failedDirectivesForFingerprint(ledger, row.jobId, fingerprint, binding);
  if (abandoned !== null) {
    return refuse(`the owner abandoned conflict-integration directive ${abandoned} for head ${row.headSha.slice(0, 12)} with its outcome unknown — no automatic retry`);
  }
  if (failed >= 2) {
    return refuse(`a conflict-integration directive for head ${row.headSha.slice(0, 12)} already failed ${failed}×`);
  }
  return act('send-directive', {
    endpoint: 'POST /api/silas/directive',
    job_id: row.jobId,
    rule_id: 'pr-conflict-rebase',
    blocker_fingerprint: fingerprint,
    ...(binding === undefined ? {} : { conflict_pr_url: binding.prUrl }),
    directive: renderConflictDirective(row),
    ...holdFields(hold),
  });
}

/** `clean-abort-service-restart`: re-arm the proved clean abort's head. */
function planCleanAbortRebrief(row: PrWithoutReviewRow, ledger: AutopilotLedger): Verdict {
  const cleanAbort = row.cleanAbort;
  if (cleanAbort === undefined) return refuse('the row is not a clean-abort row');
  const eligible = reviewEligible(ledger, row.jobId);
  if (eligible !== null) return refuse(eligible);
  const hold: DecisionHoldTriple = { signal: 'clean-abort-service-restart', basis: `round:${cleanAbort.roundId}` };
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  const round = ledger.getRound(cleanAbort.roundId);
  if (round === null || round.jobId !== row.jobId) return refuse('the clean-abort round does not belong to this job');
  // Freshness: the re-arm freezes the PROVED delivered head, so a delivery
  // that moved the head since the abort makes the re-arm stale.
  const delivered = ledger.latestJobEvent(row.jobId, 'job.delivered');
  const sha = delivered === null ? null : deliveredTargetSha(delivered);
  if (sha === null) return refuse('the delivered head is not resolvable — the re-arm cannot be bound');
  if (round.targetRef !== sha) return refuse('the delivered head moved since the aborted round — the re-arm is stale');
  // Issue #243 R2-H4: carry the ORIGINALLY proved head A through the ops
  // admission. The binding must never re-read a newer delivery B and bind it
  // under A's abort provenance; freeze-time then validates A, not B.
  return act('trigger-review', {
    endpoint: 'POST /api/dispatch/review',
    job_id: row.jobId,
    rule_id: 'clean-abort-service-restart',
    source_round_id: cleanAbort.roundId,
    target_ref: sha,
    bound_delivered_sha: sha,
    ...holdFields(hold),
  });
}

/** `pr-review-trigger`: arm the first/re-review on a green delivered head. */
function planReviewTrigger(row: PrWithoutReviewRow, ledger: AutopilotLedger): Verdict {
  if (row.cleanAbort !== undefined) return refuse('the clean-abort rule owns this row');
  const eligible = reviewEligible(ledger, row.jobId);
  if (eligible !== null) return refuse(eligible);
  const job = ledger.getJob(row.jobId);
  const hold: DecisionHoldTriple = {
    signal: 'pr-review-trigger',
    basis: job === null ? 'pr-review:unknown' : `pr-review:${job.prUrl ?? 'none'}`,
  };
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  // #187's final eligibility recheck: the green must be ON the delivered
  // head — a green from an older commit never authorizes the arm. Issue #243
  // F-M2: the LATEST repo/PR/SHA-bound observation governs, so a historical
  // green cannot survive a newer failed/pending observation at the same head.
  const delivered = ledger.latestJobEvent(row.jobId, 'job.delivered');
  const deliveredSha = delivered === null ? null : deliveredTargetSha(delivered);
  if (deliveredSha === null) return refuse('the delivered head is not resolvable — the arm cannot be bound');
  const observation = latestCiObservation(ledger, row.jobId);
  if (observation === null || observation.malformed || observation.sha !== deliveredSha || observation.status !== 'green') {
    return refuse('the newest CI observation on the delivered head is not usable green');
  }
  // Repo/PR binding (issue #243 F-M2): the observation must carry the
  // repository it was observed on and, when the job names a pull, the same
  // pull. A missing/malformed/wrong binding never authorizes this lane.
  if (observation.repo === null) {
    return refuse('the newest CI observation carries no repository binding');
  }
  if (!observation.repo.endsWith(`/${row.repo}`)) {
    return refuse('the newest CI observation was observed on a different repository');
  }
  if (job !== null && job.prUrl !== null) {
    const match = /\/([0-9]+)\/?$/u.exec(job.prUrl);
    const jobPr = match === null ? null : Number(match[1]);
    if (jobPr !== null && Number.isFinite(jobPr)) {
      if (observation.pr === null) return refuse('the newest CI observation carries no pull-request binding');
      if (observation.pr !== jobPr) return refuse('the newest CI observation belongs to a different pull request');
    }
  }
  // The reviewed head is the one the green proved: bind it exactly, so the
  // awaited review setup cannot re-resolve a newer live PR head and the
  // freeze boundary re-proves the same delivered sha (issue #187).
  return act('trigger-review', {
    endpoint: 'POST /api/dispatch/review',
    job_id: row.jobId,
    rule_id: 'pr-review-trigger',
    target_ref: deliveredSha,
    bound_delivered_sha: deliveredSha,
    ...holdFields(hold),
  });
}

/** `sweep-ack`: release a terminal job's own lane. The release surface
 * re-proves terminality and child-worker state itself. A lane whose release
 * is paused is left to its card. */
function planSweepAck(row: ReleaseEligibleRow, ledger: AutopilotLedger): Verdict {
  const job = ledger.getJob(row.jobId);
  if (job === null) return refuse('job not found');
  if (job.status !== 'merged' && job.status !== 'done' && job.status !== 'binned') {
    return refuse(`job is ${job.status} — sweep-ack releases only terminal lanes`);
  }
  // A no-recheck preservation hold remains effective even when a newer
  // monitoring decision has re-opened the ordinary coverage query. A lane
  // whose tree is already gone is only reconciled, never removed.
  const lane = ledger.listWorktrees({ jobId: job.id }).find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
  const treeGone = lane !== undefined && !laneTreeStands(lane.path);
  const durable = lane === undefined
    ? durableSweepAckHold(ledger, job.id)
    : durableSweepAckHoldWhileTreeStands(ledger, job.id, lane.path);
  if (durable !== null) return refuse(`an active decision (${durable.id}) indefinitely holds the job's lane release`);
  // Issue #243 R2-H1: a valid decision-memory hold covers the terminal lane
  // exactly like every other family's row. The terminality check above is
  // why this family cannot use the shared `fencesHold` (which refuses every
  // terminal status); it queries coverage directly. A missing tree is only
  // reconciled without removal, so neither the durable nor the generic
  // sweep-ack guard blocks it.
  const covered = treeGone ? null : decisionHold(ledger, row.jobId, sweepAckHold(job));
  if (covered !== null) return refuse(covered);
  // Releasing a paused lane again would copy its untracked files again and
  // replace the card that asks about it.
  if (pauseAwaitsAnswer(ledger, row.jobId)) return refuse('its release is paused, and its card already asks the owner');
  return act('release-lane', {
    endpoint: 'POST /api/dispatch/release',
    job_id: row.jobId,
    rule_id: 'sweep-ack',
    // Carried so the ops mutation boundary can re-prove the SAME coverage
    // after its own awaited seam (R2-H1's final mutation boundary).
    hold_signal: 'sweep-ack',
    hold_basis: `status:${job.status}`,
  });
}

/** `delivered-pr-register`: exactly one open PR for the delivered branch. */
async function planDeliveredPrRegister(
  row: DeliveredWithoutPrRow,
  ledger: AutopilotLedger,
  listOpenPrsForHead: SilasAutopilotOps['listOpenPrsForHead'],
  skippedHosts: ReadonlyMap<string, PrLookupFailureReason>,
): Promise<Verdict> {
  const hold = deliveredPrRegisterHold(ledger, row.jobId);
  const eligible = reviewEligible(ledger, row.jobId);
  if (eligible !== null) return refuse(eligible);
  const fence = fencesHold(ledger, row.jobId, hold);
  if (fence !== null) return refuse(fence);
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  const revisionFence = deliveredRevisionFence(ledger, row.jobId);
  if (revisionFence !== null) return refuse(revisionFence);
  const job = ledger.getJob(row.jobId);
  if (job === null) return refuse('job not found');
  if (job.prUrl !== null) return refuse('the job already carries a PR');
  const deliveredSeq = ledger.latestJobEvent(row.jobId, 'job.delivered')?.seq ?? null;
  if (row.branch === null || row.branch.trim() === '') return refuse('the delivered lane has no branch to ask the origin about');
  if (row.lanePath === null || row.lanePath.trim() === '') {
    return refuse('the delivered lane has no worktree path to resolve its remote from');
  }
  const lookup = await listOpenPrsForHead({ repoPath: row.lanePath, branch: row.branch,
    ...(skippedHosts.size === 0 ? {} : { skippedHosts }) });
  if (lookup.kind === 'refused') {
    if (lookup.reason === 'unresolved-origin') return refuse('the delivered lane has no resolvable origin — no provider was asked');
    if (lookup.reason === 'changed-origin') return refuse('the delivered lane origin changed during discovery');
    if (lookup.reason === 'skipped-origin') {
      // The same finite vocabulary guard as a failure reason: no port string enters the log.
      const reasons: readonly string[] = PR_LOOKUP_FAILURE_REASONS;
      const skippedFor = reasons.includes(lookup.skippedFor) ? lookup.skippedFor : 'read-failed';
      return refuse(`this origin host already failed this pass (${skippedFor}) — its remaining reads wait for the next pass`);
    }
    return refuse('the delivered lane origin has an unsupported provider — no provider was asked');
  }
  if (lookup.kind === 'failed') return { kind: 'lookup-failed', provider: lookup.provider, reason: lookup.reason,
    ...(lookup.skipKey === undefined ? {} : { skipKey: lookup.skipKey }) };
  const pulls = lookup.pulls;
  if (pulls.length === 0) return refuse('no open PR was found for the delivered branch');
  const [pull] = pulls;
  if (pulls.length > 1 || pull === undefined) {
    return refuse(`${pulls.length} open PRs were found for the delivered branch — ambiguous`);
  }
  // Recheck EVERY eligibility/ownership/link fence after the awaited lookup
  // (issue #243 M5/R2-H5): a competing registration, a writer that claimed
  // the lane, a terminal transition or a valid hold that landed during the
  // network window must refuse this stale decision. The `setJobPr` call at
  // the ops boundary overwrites unconditionally, so this is the planner half
  // of the conditional mutation; the ops re-proves it once more at the
  // final mutation boundary.
  const afterEligible = reviewEligible(ledger, row.jobId);
  if (afterEligible !== null) return refuse(afterEligible);
  const afterFence = fencesHold(ledger, row.jobId, hold);
  if (afterFence !== null) return refuse(afterFence);
  if (ledger.hasUnsettledVerificationRun(row.jobId)) return refuse('a verification is already in flight on this lane');
  const afterRevision = deliveredRevisionFence(ledger, row.jobId);
  if (afterRevision !== null) return refuse(afterRevision);
  if ((ledger.latestJobEvent(row.jobId, 'job.delivered')?.seq ?? null) !== deliveredSeq) return refuse('the delivery changed during discovery');
  const afterLookup = ledger.getJob(row.jobId);
  if (afterLookup === null) return refuse('job not found');
  if (afterLookup.prUrl !== null) return refuse('the job already carries a PR');
  return { kind: 'act', call: {
    action: 'register-pr',
    wouldCall: {
      endpoint: 'POST /api/dispatch/pr',
      job_id: row.jobId,
      url: pull.url,
      branch: row.branch,
      hold_signal: hold.signal,
      hold_basis: hold.basis,
    },
    ...(lookup.origin === undefined ? {} : { origin: lookup.origin }),
    deliveredSeq,
  } };
}

// ------------------------------------------------------------------
// The pass
// ------------------------------------------------------------------

export interface AutopilotRuleCounts {
  readonly mode: SilasAutopilotRuleMode;
  readonly decisions: number;
  readonly enforced: number;
  readonly refusals: number;
  readonly failures: number;
}

/** The mutable accumulator behind {@link AutopilotRuleCounts}. */
interface MutableRuleCounts {
  mode: SilasAutopilotRuleMode;
  decisions: number;
  enforced: number;
  refusals: number;
  failures: number;
}

export interface AutopilotLookupFailure {
  readonly rule: SilasAutopilotRuleId;
  readonly job: string;
  readonly provider: 'github' | 'gitlab' | 'unknown';
  readonly reason: PrLookupFailureReason;
}

export interface SilasAutopilotPassResult extends Record<string, unknown> {
  readonly ok: boolean;
  readonly enabled: boolean;
  readonly decisions: number;
  readonly enforced: number;
  readonly refusals: number;
  readonly failures: number;
  /** Bounded by the family row cap; only safe fixed classifications. */
  readonly lookupFailures: readonly AutopilotLookupFailure[];
  readonly rules: Readonly<Record<string, AutopilotRuleCounts>>;
}

/** Rotate a bounded family's starting job across scheduled passes.
 * When the saved cursor target disappears (its lane was released by cleanup
 * between passes), continue from the first row still present after it in
 * the previous order; never silently rewind to the start of the family. */
class JobRowRotation<Row extends { readonly jobId: string }> {
  private nextJob: string | null = null;
  private lastOrder: readonly string[] = [];

  order(rows: readonly Row[]): readonly Row[] {
    const ids = rows.map((row) => row.jobId);
    let index = 0;
    if (this.nextJob !== null) {
      const direct = ids.indexOf(this.nextJob);
      if (direct >= 0) {
        index = direct;
      } else {
        const previous = this.lastOrder.indexOf(this.nextJob);
        if (previous >= 0) {
          for (let step = 1; step <= this.lastOrder.length; step += 1) {
            const candidate = this.lastOrder[(previous + step) % this.lastOrder.length]!;
            const found = ids.indexOf(candidate);
            if (found >= 0) {
              index = found;
              break;
            }
          }
        }
      }
    }
    return [...rows.slice(index), ...rows.slice(0, index)];
  }

  advance(rows: readonly Row[], consumed: number): void {
    if (consumed <= 0 || rows.length === 0) return;
    this.nextJob = rows[consumed % rows.length]?.jobId ?? null;
    this.lastOrder = rows.map((row) => row.jobId);
  }
}

/** Fairness does not add provider reads or change the family cap. */
export class DeliveredPrRotation extends JobRowRotation<DeliveredWithoutPrRow> {}
/** A permanently held prefix must not starve later unheld release rows. */
export class SweepAckRotation extends JobRowRotation<ReleaseEligibleRow> {}

export interface SilasAutopilotInput {
  readonly digest: SilasOpsDigest;
  readonly config: SilasAutopilotConfig;
  readonly ledger: AutopilotLedger;
  readonly ops: SilasAutopilotOps;
  /** Calls that did not finish and still wait. The hook keeps one for the
   * service's life; absent, nothing carries over from an earlier pass. */
  readonly refusedCalls?: RefusedCalls;
  /** The production hook retains this cursor across ordinary observations. */
  readonly deliveredPrRotation?: DeliveredPrRotation;
  /** The production hook also retains the sweep-ack cursor across passes. */
  readonly sweepAckRotation?: SweepAckRotation;
  readonly log?: Log;
}

/** Nesting or an array past these is no decision: refused by name, never a
 * stack overflow or a walk over a huge sparse array. */
const MAX_CANONICAL_DEPTH = 256;
const MAX_CANONICAL_ITEMS = 100_000;
/** Values visited in one serialization, shared or not: the whole walk is bounded. */
const MAX_CANONICAL_NODES = 1_000_000;
/** A BigInt, boxed or not, by its internal slot — never by a spoofable tag. */
const isBigIntValue = (value: unknown): boolean => {
  if (typeof value === 'bigint') return true;
  if (typeof value !== 'object' || value === null) return false;
  try { BigInt.prototype.valueOf.call(value); return true; } catch { return false; }
};

/** JSON with every object's keys sorted (by code unit): two equal decisions
 * built in a different key order — or read back from the ledger — hash
 * alike. Otherwise values serialize as JSON.stringify would: `toJSON(key)`
 * called once per value; boxed numbers and strings unwrapped through
 * ToNumber/ToString, boxed booleans by their value; `undefined`, function and
 * symbol members dropped (null in an array, holes included); non-finite
 * numbers as null. A cycle, a BigInt, nesting past MAX_CANONICAL_DEPTH, an
 * array past MAX_CANONICAL_ITEMS, or a throwing toJSON or getter is refused
 * by name (unlike JSON.stringify, which has no bounds). Exported for its own
 * tests. */
export function canonicalJson(value: unknown): string {
  const ancestors = new Set<object>();
  let visited = 0;
  const unreadable = (where: string, error: unknown): TypeError => new TypeError(`canonicalJson: the value at ${JSON.stringify(where)} cannot be read`, { cause: error });
  const serialize = (input: unknown, key: string): string | undefined => {
    if ((visited += 1) > MAX_CANONICAL_NODES) throw new TypeError(`canonicalJson: more than ${String(MAX_CANONICAL_NODES)} values have no canonical form`);
    let resolved: unknown;
    try {
      resolved = input !== null && typeof input === 'object' && typeof (input as { toJSON?: unknown }).toJSON === 'function'
        ? (input as { toJSON(key: string): unknown }).toJSON(key) : input;
      if (resolved instanceof Number) resolved = Number(resolved);
      else if (resolved instanceof String) resolved = String(resolved);
      else if (resolved instanceof Boolean) resolved = Boolean.prototype.valueOf.call(resolved);
    } catch (error) {
      throw unreadable(key, error);
    }
    if (resolved === undefined || typeof resolved === 'function' || typeof resolved === 'symbol') return undefined;
    if (isBigIntValue(resolved)) throw new TypeError('canonicalJson: a BigInt has no JSON form');
    if (resolved === null || typeof resolved !== 'object') return JSON.stringify(resolved);
    if (ancestors.has(resolved)) throw new TypeError('canonicalJson: a circular structure has no JSON form');
    if (ancestors.size >= MAX_CANONICAL_DEPTH) throw new TypeError(`canonicalJson: nesting deeper than ${String(MAX_CANONICAL_DEPTH)} has no canonical form`);
    const node = resolved;
    ancestors.add(node);
    try {
      // A proxy can revoke itself as late as its last prototype read above,
      // so even this check is refused by name.
      let isArray: boolean;
      try { isArray = Array.isArray(node); } catch (error) { throw unreadable(key, error); }
      if (isArray) {
        let length: unknown;
        try { length = (node as unknown[]).length; } catch (error) { throw unreadable(key, error); }
        // A proxied array can answer any length: only a whole count is one.
        if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) throw unreadable(key, new TypeError(`its length is not a whole count (${typeof length})`));
        if (length > MAX_CANONICAL_ITEMS) throw new TypeError(`canonicalJson: an array of ${String(length)} items has no canonical form`);
        const items: string[] = [];
        for (let index = 0; index < length; index += 1) {
          let member: unknown;
          try { member = (node as unknown[])[index]; } catch (error) { throw unreadable(String(index), error); }
          items.push(serialize(member, String(index)) ?? 'null');
        }
        return `[${items.join(',')}]`;
      }
      let keys: string[];
      try { keys = Object.keys(node); } catch (error) { throw unreadable(key, error); }
      const members = keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).flatMap((member) => {
        let value: unknown;
        try { value = (node as Record<string, unknown>)[member]; } catch (error) { throw unreadable(member, error); }
        const text = serialize(value, member);
        return text === undefined ? [] : [`${JSON.stringify(member)}:${text}`];
      });
      return `{${members.join(',')}}`;
    } finally { ancestors.delete(node); }
  };
  return serialize(value, '') ?? 'null';
}

/** The identity of one decision: what it would call, and in which mode. */
function decisionFingerprint(decision: { readonly action: unknown; readonly would_call: unknown; readonly mode: unknown }): string {
  return createHash('sha256')
    .update(canonicalJson({ action: decision.action, would_call: decision.would_call, mode: decision.mode }))
    .digest('hex');
}

/** A recorded decision's fingerprint; a decision recorded before #369
 * carried none, so it is derived from the same fields it would have hashed
 * (an upgrade never re-records an unchanged decision). */
function recordedFingerprint(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const recorded = payload as { readonly fingerprint?: unknown; readonly action?: unknown; readonly would_call?: unknown; readonly mode?: unknown };
  if (typeof recorded.fingerprint === 'string') return recorded.fingerprint;
  return decisionFingerprint({ action: recorded.action, would_call: recorded.would_call, mode: recorded.mode });
}

/**
 * Run every enabled family against the freshly computed digest. One pass
 * per deterministic observation; a family that refuses or fails leaves its
 * row untouched for LLM Silas.
 */
export async function runSilasAutopilot(input: SilasAutopilotInput): Promise<SilasAutopilotPassResult> {
  const log = input.log ?? ((): void => {});
  const refusedCalls = input.refusedCalls ?? new RefusedCalls();
  const counts: Record<string, MutableRuleCounts> = {};
  // Action failures already consume a decision. Planner read failures have no
  // decision or refusal, so count them separately for the existing row cap.
  const plannerFailures: Partial<Record<SilasAutopilotRuleId, number>> = {};
  const lookupFailures: AutopilotLookupFailure[] = [];
  const skippedHosts = new Map<string, PrLookupFailureReason>();
  for (const ruleId of SILAS_AUTOPILOT_RULE_IDS) {
    counts[ruleId] = {
      mode: autopilotRuleMode(input.config, ruleId),
      decisions: 0,
      enforced: 0,
      refusals: 0,
      failures: 0,
    };
  }
  if (!input.config.enabled) {
    return { ok: true, enabled: false, decisions: 0, enforced: 0, refusals: 0, failures: 0, lookupFailures, rules: counts };
  }

  /** One call's identity in its family's mode: the decision's fingerprint. */
  const callFingerprint = (ruleId: SilasAutopilotRuleId, call: AutopilotCall): string =>
    decisionFingerprint({ action: call.action, would_call: call.wouldCall, mode: counts[ruleId]!.mode });

  const decline = (ruleId: SilasAutopilotRuleId, jobId: string, reason: string): void => {
    counts[ruleId]!.refusals += 1;
    log('info', 'silas autopilot refused — leaving the row to LLM Silas', { rule: ruleId, job: jobId, reason });
  };

  /** Record one decision and (in enforce mode) perform exactly one call.
   * The decision EVENT is recorded only when it differs from this rule's
   * LAST recorded decision for the job (#369): a row that persists
   * unchanged across passes is the same decision and never inflates the
   * would-do record, while any change (call or mode) records anew — so
   * A, A, B, A records A, B, A. The pass's `decisions` count still counts
   * every decision this pass made, recorded or not, and an enforce-mode
   * call still runs each pass (calls carry their own idempotent receipts). */
  const decide = async (row: AutopilotRowKey, call: AutopilotCall): Promise<void> => {
    const { ruleId, jobId } = row;
    const rule = counts[ruleId]!;
    rule.decisions += 1;
    const fingerprint = callFingerprint(ruleId, call);
    // The rule's newest decision over the job's complete record: other
    // rules' decisions can never push it out of a window.
    const latest = input.ledger.latestJobEventByPayloadField(jobId, AUTOPILOT_DECISION_EVENT, 'rule_id', ruleId);
    if (latest === null || recordedFingerprint(latest.payload) !== fingerprint) {
      input.ledger.appendCustomEvent({
        kind: AUTOPILOT_DECISION_EVENT,
        jobId,
        payload: {
          rule_id: ruleId,
          job: jobId,
          action: call.action,
          would_call: call.wouldCall,
          mode: rule.mode,
          fingerprint,
        },
      });
    }
    if (rule.mode !== 'enforce') return;
    try {
      const outcome = await performCall(ruleId, jobId, call, input.ops);
      rule.enforced += 1;
      if (outcome === 'deferred') refusedCalls.remember(input.ledger, row, fingerprint);
      else refusedCalls.finished(row);
    } catch (error) {
      // A refused or failed call is not a receipt: the row stays for LLM
      // Silas, and the pass reports the failure honestly.
      rule.failures += 1;
      refusedCalls.remember(input.ledger, row, fingerprint);
      log('warn', 'silas autopilot action failed — the row stays for LLM Silas', {
        rule: ruleId,
        job: jobId,
        error: String(error).slice(0, 300),
      });
    }
  };

  const plan = async (
    ruleId: SilasAutopilotRuleId,
    jobId: string,
    settle: () => Verdict | Promise<Verdict>,
    scope?: string,
  ): Promise<void> => {
    const row: AutopilotRowKey = { ruleId, jobId, ...(scope === undefined ? {} : { scope }) };
    const rule = counts[ruleId]!;
    // `off` means the family does not run at all: no decision, no refusal
    // count, no log, and NO planner side effect (the delivered-pr-register
    // planner performs a provider lookup). Its rows stay for LLM Silas
    // untouched.
    if (rule.mode === 'off') return;
    // The pass budget is applied BEFORE the planner runs (issue #243 M6): a
    // surplus row is skipped without spending a sequential lookup. A skipped
    // row is left for LLM Silas exactly as a refusal is.
    if (rule.decisions + rule.refusals + (plannerFailures[ruleId] ?? 0) >= MAX_ROWS_PER_FAMILY) return;
    // An enforced release asks origin (off the event loop since #707, but
    // the pass waits for each one), so one pass makes only as many as the
    // disk budget's; the rest wait for later passes.
    if (ruleId === 'sweep-ack' && rule.mode === 'enforce' && rule.enforced + rule.failures >= MAX_RELEASES_PER_PASS) return;
    // #680 M1: a lane whose implementer holds an open provider policy stop
    // is terminal for every writer family: refused each pass (never sent,
    // never retried) and escalated once per stop in enforce mode.
    const policyStop = WRITER_FAMILIES.has(ruleId) ? input.ledger.openPolicyStop(jobId) : null;
    if (policyStop !== null) {
      decline(ruleId, jobId, `the lane is under provider policy stop ${String(policyStop.stopSeq)} (implementer ${policyStop.agentId}); ` +
        'it takes no directive or re-brief — bin the job and dispatch fresh work');
      if (rule.mode === 'enforce') {
        try {
          input.ops.escalatePolicyStoppedLane({ jobId, agentId: policyStop.agentId, stopSeq: policyStop.stopSeq, ruleId });
        } catch (error) {
          rule.failures += 1;
          log('warn', 'silas autopilot could not escalate a policy-stopped lane — retried next pass', {
            rule: ruleId, job: jobId, error: String(error).slice(0, 300),
          });
        }
      }
      return;
    }
    const resolved = await settle();
    if (resolved.kind === 'refuse') {
      decline(ruleId, jobId, resolved.reason);
      return;
    }
    if (resolved.kind === 'lookup-failed') {
      rule.failures += 1;
      plannerFailures[ruleId] = (plannerFailures[ruleId] ?? 0) + 1;
      // Guard even an incorrectly implemented port: only this finite
      // vocabulary, never arbitrary provider strings, enters the log.
      const reasons: readonly string[] = PR_LOOKUP_FAILURE_REASONS;
      const provider = resolved.provider === 'github' || resolved.provider === 'gitlab' ? resolved.provider : 'unknown';
      const reason: PrLookupFailureReason = reasons.includes(resolved.reason) ? resolved.reason : 'read-failed';
      if (resolved.skipKey !== undefined && HOST_WIDE_LOOKUP_FAILURES.has(reason)) skippedHosts.set(resolved.skipKey, reason);
      const failure: AutopilotLookupFailure = { rule: ruleId, job: jobId, provider, reason };
      lookupFailures.push(failure);
      // glab that cannot read at all fails every GitLab row the same way
      // until the owner acts: it is an error naming the fix, not a warning.
      const remedy = GLAB_REMEDIES[reason];
      if (remedy === undefined) {
        log('warn', 'silas autopilot provider lookup failed — the row stays for LLM Silas', { ...failure });
      } else {
        log('error', `silas autopilot cannot read GitLab through glab (${reason}) — ${remedy}; the row stays for LLM Silas`, { ...failure, remedy });
      }
      return;
    }
    if (rule.mode === 'enforce') {
      // A wait is a refusal: nothing is recorded or called, and the pass is
      // not failed by it.
      const waiting = refusedCalls.waiting(input.ledger, row, callFingerprint(ruleId, resolved.call)) ??
        waitAfterFailedRequest(input.ledger, ruleId, jobId, resolved.call, refusedCalls.now());
      if (waiting !== null) {
        decline(ruleId, jobId, waiting);
        return;
      }
    }
    await decide(row, resolved.call);
  };

  const digest = input.digest;
  for (const row of digest.verdictsAwaitingDirective) {
    const rung = uniformAdvice(row.recurringBlockers);
    if (rung === 'directive') {
      await plan('verdict-rung-directive', row.jobId, () => planVerdictDirective(row, input.ledger));
    } else if (rung === 'rebrief') {
      await plan('verdict-rung-rebrief', row.jobId, () => planVerdictRebrief(row, input.ledger));
    } else if (counts['verdict-rung-directive']!.mode !== 'off' && counts['verdict-rung-rebrief']!.mode !== 'off') {
      decline(
        'verdict-rung-directive',
        row.jobId,
        row.recurringBlockers.length === 0
          ? 'the verdict row carries no structured blocker to template'
          : `the blockers do not uniformly name one rung (advice: ${row.recurringBlockers.map((b) => b.advice).join(', ')})`,
      );
    }
  }
  for (const row of digest.verificationFailures) {
    await plan('verification-repair', row.jobId, () => planVerificationRepair(row, input.ledger), row.scope ?? '');
  }
  for (const row of digest.conflictingPrs) {
    await plan('pr-conflict-rebase', row.jobId, () => planConflictRebase(row, input.ledger));
  }
  for (const row of digest.prWithoutReview) {
    if (row.cleanAbort !== undefined) {
      await plan('clean-abort-service-restart', row.jobId, () => planCleanAbortRebrief(row, input.ledger));
    } else {
      await plan('pr-review-trigger', row.jobId, () => planReviewTrigger(row, input.ledger));
    }
  }
  const sweepRotation = input.sweepAckRotation ?? new SweepAckRotation();
  const sweepRows = sweepRotation.order(digest.releaseEligible);
  for (const row of sweepRows) {
    await plan('sweep-ack', row.jobId, () => planSweepAck(row, input.ledger));
  }
  const sweepCounts = counts['sweep-ack']!;
  sweepRotation.advance(sweepRows, sweepCounts.decisions + sweepCounts.refusals + (plannerFailures['sweep-ack'] ?? 0));
  const rotation = input.deliveredPrRotation ?? new DeliveredPrRotation();
  const deliveredRows = rotation.order(digest.deliveredWithoutPr);
  for (const row of deliveredRows) {
    await plan('delivered-pr-register', row.jobId, () =>
      planDeliveredPrRegister(row, input.ledger, input.ops.listOpenPrsForHead, skippedHosts),
    );
  }
  const deliveredCounts = counts['delivered-pr-register']!;
  rotation.advance(deliveredRows, deliveredCounts.decisions + deliveredCounts.refusals + (plannerFailures['delivered-pr-register'] ?? 0));

  const totals = Object.values(counts).reduce(
    (acc, rule) => ({
      decisions: acc.decisions + rule.decisions,
      enforced: acc.enforced + rule.enforced,
      refusals: acc.refusals + rule.refusals,
      failures: acc.failures + rule.failures,
    }),
    { decisions: 0, enforced: 0, refusals: 0, failures: 0 },
  );
  return { ok: totals.failures === 0, enabled: true, ...totals, lookupFailures, rules: counts };
}

/** Perform the one call a decision names. Together with the planners above
 * this is the single place a digest row becomes a service call. */
async function performCall(
  ruleId: SilasAutopilotRuleId,
  jobId: string,
  call: AutopilotCall,
  ops: SilasAutopilotOps,
): Promise<ReviewTriggerOutcome | void> {
  const stringField = (field: string): string => String(call.wouldCall[field] ?? '');
  const optionalField = (field: string): string | undefined => {
    const value = call.wouldCall[field];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  // The family/basis coverage identity every mutation-capable family carries
  // so the ops admission boundary can re-prove it after awaited seams
  // (issue #243 F-H2). Absent → the boundary cannot re-prove (legacy rows).
  const holdSignal = optionalField('hold_signal');
  const holdBasis = optionalField('hold_basis');
  const holdFields = holdSignal === undefined || holdBasis === undefined
    ? {}
    : { hold: { signal: holdSignal, basis: holdBasis } as DecisionHoldTriple };
  switch (ruleId) {
    case 'verdict-rung-directive':
    case 'verification-repair':
    case 'pr-conflict-rebase': {
      const sourceRoundId = optionalField('source_round_id');
      const blockerFingerprint = optionalField('blocker_fingerprint');
      const conflictPrUrl = optionalField('conflict_pr_url');
      await ops.sendDirective({
        jobId,
        directive: stringField('directive'),
        ruleId,
        ...(sourceRoundId === undefined ? {} : { sourceRoundId }),
        ...(blockerFingerprint === undefined ? {} : { blockerFingerprint }),
        ...(conflictPrUrl === undefined ? {} : { conflictPrUrl }),
        ...holdFields,
      });
      return;
    }
    case 'verdict-rung-rebrief': {
      await ops.sendRebrief({
        jobId,
        note: stringField('note'),
        ruleId,
        sourceRoundId: stringField('source_round_id'),
        ...holdFields,
      });
      return;
    }
    case 'clean-abort-service-restart': {
      return ops.triggerReview({ jobId, ruleId, sourceRoundId: stringField('source_round_id'), ...holdFields });
    }
    case 'pr-review-trigger': {
      // The reviewed head is bound to the sha the green proved (issue #187),
      // so the awaited review setup cannot re-resolve a newer live PR head.
      const targetRef = optionalField('target_ref');
      const boundDeliveredSha = optionalField('bound_delivered_sha');
      return ops.triggerReview({
        jobId,
        ruleId,
        ...(targetRef === undefined ? {} : { targetRef }),
        ...(boundDeliveredSha === undefined ? {} : { boundDeliveredSha }),
        ...holdFields,
      });
    }
    case 'delivered-pr-register': {
      await ops.registerPr({ jobId, url: stringField('url'), ruleId, ...holdFields,
        ...(call.origin === undefined ? {} : { origin: call.origin }),
        ...(call.deliveredSeq === undefined ? {} : { deliveredSeq: call.deliveredSeq }) });
      return;
    }
    case 'sweep-ack': {
      await ops.releaseLane({ jobId, ruleId, ...holdFields });
      return;
    }
  }
}
