/**
 * The production binding of {@link SilasAutopilotOps} (issue #243).
 *
 * One rule: the autopilot reaches the service through the SAME functions
 * the HTTP endpoints compose — never HTTP. The endpoints themselves are
 * request handlers (they read a body, answer a status, and track an
 * in-process controller); this module is the service half of those
 * handlers, in the same order, with the same durable receipts. Where the
 * endpoint's answer is a 202 because the worker turn is long, this module
 * starts the turn in the background for exactly the same reason: the
 * deterministic pass that calls it must stay bounded.
 *
 * Provenance: every receipt the autopilot can write carries its `rule_id`
 * and `source: 'silas-autopilot'`, so #214's agreement read can never
 * confuse a machine action with the model's own. The re-brief's
 * `silas.rebrief` receipt is written by the existing durable finalizer from
 * its request marker; the marker schema carries `source` (issue #243 M3),
 * so that receipt replays the autopilot provenance too — restart-safe,
 * exactly like its `rule_id`.
 */
import type { LedgerApi } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import type { PacingGate, RetrySettlement } from '../runtime/pacing.js';
import type { NativeAgentTool } from '../runtime/types.js';
import type { LessonsReferencePort } from '../lessons/types.js';
import type { LogLevel } from '../logger.js';
import { ghRateLimited, GhTimeoutError, type GhApiPort, type RepoRef } from './github-poll.js';
import { isGitHubRemote } from './review-path.js';
import { isGitLabDiscoveryHost, readGitLabDeliveredPrs, type GitLabDeliveredPrReader } from './gitlab-delivered-pr.js';
import { normalizedHost } from './perkins-review/gitlab-mr-read.js';
import { BranchBusyError } from './branch-idle.js';
import { assertNoProviderPolicyStop, ProviderPolicyStoppedError, type DirectiveRegistry } from './fix-directive.js';
import { ReviewInProgressError, ReviewSupersessionUnconfirmedError, type ReviewRequestInput, type ReviewRequestOutcome } from './perkins.js';
import type { RecoveryNotifications } from './rebrief-recovery.js';
import { DirectivePromptRefusedError, executeAcceptedDirective, type DirectiveProgressDeps } from './directive-progress.js';
import { deliveredTargetSha } from './silas-driver.js';
import {
  AUTOPILOT_SOURCE,
  POLICY_STOPPED_LANE_EVENT,
  decisionHold,
  deliveredPrRegisterHold,
  deliveredRevisionFence,
  fencesHold,
  gitLabConflictIntent,
  HOST_WIDE_LOOKUP_FAILURES,
  latestCiObservation,
  reviewEligible,
  sweepAckHold,
  type AutopilotOriginBinding,
  type AutopilotPrLookup,
  type DecisionHoldTriple,
  type PrLookupFailureReason,
  type ReviewTriggerOutcome,
  type SilasAutopilotOps,
} from './silas-autopilot.js';
import { resolvePreservationReference, type PreservationReference } from './silas-preservation-reference.js';
import type { SilasAutopilotRuleId } from './silas-rules.js';
import type { WorktreePort, WorktreeSweepResult } from './worktree-port.js';
import { durableSweepAckHoldWhileTreeStands, laneTreeStands } from '../worktrees/release-protection.js';

/** The skip key a missing glab sets: it speaks for every GitLab host. */
const ANY_GITLAB_HOST = 'gitlab:*';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/** The dispatch-service surface `POST /api/dispatch/pr` calls. */
export interface AutopilotDispatchSurface {
  recordPr(jobId: string, url: string): { readonly prUrl: string | null };
}

/** The review-wave surface `POST /api/dispatch/review` and
 * `POST /api/silas/directive|rebrief` call. */
export interface AutopilotWaveSurface {
  /** Owner rules 3/5 writer admission: a live review whose candidate is
   * still current REFUSES the writer (the branch stays frozen until the
   * verdict); a review made obsolete by a pending material correction is
   * superseded by the gate. The writer paths must call this BEFORE
   * {@link clearLaneForWriter} — the gate does not establish permission. */
  assertWriterAdmissible(jobId: string): void;
  /** Returns the supersession record (a `Promise<void>`-compatible await
   * target); only rejection matters here. */
  clearLaneForWriter(input: { readonly jobId: string; readonly writer: string }): Promise<unknown>;
  requestReview(input: ReviewRequestInput): Promise<ReviewRequestOutcome>;
}

export interface SilasAutopilotOpsDeps {
  readonly ledger: LedgerApi;
  readonly wave: AutopilotWaveSurface;
  readonly registry: DirectiveRegistry;
  readonly worktrees: WorktreePort;
  readonly dispatch: AutopilotDispatchSurface;
  /** The GitHub port: `gh pr list --head` is asked through this, never by
   * shelling out from the autopilot. */
  readonly gh: Pick<GhApiPort, 'listPullsForHead'>;
  /** GitLab's host-scoped MR read; production reads through the user's glab login. */
  readonly gitlab?: GitLabDeliveredPrReader;
  /** Resolves a lane path to its remote (github-poll's own resolver). */
  readonly resolveRemote: (repoPath: string) => RepoRef | null;
  /** Discovery's live origin read; production must not use the poll cache at
   * the credential or registration boundary. Tests can use resolveRemote. */
  readonly resolveDiscoveryRemote?: (repoPath: string) => RepoRef | null;
  readonly workerGate?: PacingGate;
  readonly retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  readonly parentTools?: (agentId: string) => readonly NativeAgentTool[];
  readonly lessons?: LessonsReferencePort;
  /** The native directive executor's seams (the same ones the endpoints
   * pass): incident notifications and the supervised-producer fence. */
  readonly notifications: RecoveryNotifications;
  readonly pendingProducerBlockers: DirectiveProgressDeps['pendingProducerBlockers'];
  /** #339 blind-review observation for turns the autopilot starts. */
  readonly observeBlindTurn?: (jobId: string, sessionFile: string | null) => void;
  /** Service-stopping signal: aborts QUEUED directive/re-brief admission
   * waits (a producer whose seat is taken after stop never starts) and lets
   * a running prompt settle. Absent = no stop ownership (unit tests). */
  readonly stopSignal?: AbortSignal;
  readonly log?: Log;
}

/** The production ops object plus the shutdown drain the assembly owns. */
export interface SilasAutopilotOpsHandle extends SilasAutopilotOps {
  /** Join the in-flight background producers. The service-stop signal aborts
   * queued admission waits (a producer whose seat is not yet taken never
   * starts) and lets running prompts settle. This is a JOIN, never a
   * cessation claim: an unsettled producer is reported, never fabricated
   * away.
   *
   * Issue #243 F-H4 (corrected): the join is deliberately UNBOUNDED here and
   * introduces NO new grace/ceiling of its own. The caller must make the
   * disposal that releases a running producer available BEFORE this join
   * (registry disposal disposes the handles the producers await), so the join
   * settles under the EXISTING approved shutdown watchdog rather than a new
   * invented timer. */
  drain(): Promise<{ readonly settled: boolean; readonly pending: number }>;
  /** Issue #243 F-H4 (durable pre-wait checkpoint): an INSTANTANEOUS,
   * non-joining snapshot of the still-owned background producers with their
   * immutable job/operation/request/rule identity. It does NOT settle,
   * remove or release any producer, never claims cessation, and reports a
   * null `agentId` honestly while a queued producer's worker identity is not
   * yet known. It exists so the REAL shutdown path can checkpoint pending
   * ownership BEFORE its first potentially-unbounded await. */
  pendingSnapshot(): readonly PendingProducerIdentity[];
}

/** Immutable ownership identity of one in-flight background producer.
 * `requestRefs` are durable request/marker identities (a directive request
 * id or re-brief marker ids); `agentId` is the worker id once known. */
export interface PendingProducerIdentity {
  readonly operation: 'directive' | 'rebrief';
  readonly jobId: string;
  readonly ruleId: SilasAutopilotRuleId;
  readonly requestRefs: readonly string[];
  readonly agentId: string | null;
}

/** The extension of a `silas.*` receipt payload that marks it as the
 * autopilot's own work. */
export function autopilotReceiptFields(ruleId: SilasAutopilotRuleId): {
  readonly rule_id: SilasAutopilotRuleId;
  readonly source: string;
} {
  return { rule_id: ruleId, source: AUTOPILOT_SOURCE };
}

/** A machine writer's admission re-check refused the effect: a DECISION
 * (owner hold or verification ownership), never a fault while re-proving. */
export class AutopilotAdmissionRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'AutopilotAdmissionRefusedError'; }
}

export function createSilasAutopilotOps(deps: SilasAutopilotOpsDeps): SilasAutopilotOpsHandle {
  const log = deps.log ?? ((): void => {});

  /** Run a long worker turn in the background, exactly as the endpoints do
   * (their 202 answers the request before the turn settles). A failure is
   * logged: the receipt is what proves the action, so an unrecorded turn
   * leaves its row for the next pass and for LLM Silas. */
  const background = (label: string, jobId: string, run: Promise<unknown>): void => {
    void run.catch((error: unknown) => {
      log('error', `silas autopilot ${label} failed after acceptance`, {
        job: jobId,
        error: String(error).slice(0, 300),
      });
    });
  };

  // The in-flight background producers the assembly drains at shutdown
  // (issue #243 R2-H9). A producer is registered here with its immutable
  // ownership identity and removed when it settles; `drain` joins them, it
  // never asserts they ceased.
  const producers = new Set<Promise<unknown>>();
  const producerIdentities = new Map<Promise<unknown>, PendingProducerIdentity>();
  const ownProducer = (run: Promise<unknown>, identity: PendingProducerIdentity): void => {
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    producers.add(settled);
    producerIdentities.set(settled, identity);
    void settled.then(() => {
      producers.delete(settled);
      producerIdentities.delete(settled);
    });
  };
  /** Issue #243 F-H4: instantaneous non-joining pending snapshot (never
   * settles/releases a producer, never claims cessation). */
  const pendingSnapshot = (): readonly PendingProducerIdentity[] => [...producerIdentities.values()];
  const drain = async (): Promise<{ readonly settled: boolean; readonly pending: number }> => {
    // Issue #243 F-H4 (corrected): a plain join with NO invented grace/ceiling.
    // The caller disposes the producers' handles BEFORE awaiting this
    // (registry disposal), so the join settles under the existing approved
    // shutdown watchdog; an unsettled producer is reported, never claimed
    // ceased.
    if (producers.size === 0) return { settled: true, pending: 0 };
    await Promise.allSettled([...producers]);
    return { settled: producers.size === 0, pending: producers.size };
  };

  /** A stopped service never starts a new producer (issue #243 R2-H9). The
   * stop signal is what aborts a producer already queued in the pacing gate;
   * this is the synchronous refusal at the accepted boundary. */
  const requireNotStopping = (label: string): void => {
    if (deps.stopSignal?.aborted === true) {
      throw new Error(`the service is stopping — the ${label} is left for LLM Silas`);
    }
  };

  /** Verification ownership re-read at the writer's own boundary (issue #243
   * R2-H2): digest publication can be stale by the time a directive or
   * re-brief is admitted. */
  const requireNoUnsettledVerification = (jobId: string, label: string): void => {
    if (deps.ledger.hasUnsettledVerificationRun(jobId)) {
      throw new AutopilotAdmissionRefusedError(`a verification is already in flight on this lane — the ${label} is left for LLM Silas`);
    }
  };

  /** Family/basis coverage re-proved at the FINAL admission boundary (issue
   * #243 F-H2): the planner's check can be stale by the time a producer gets
   * its turn (an owner hold that lands after planning/supersession/preflight
   * must refuse before any durable or prompt effect). `hold` is absent only
   * for legacy rows the boundary cannot re-prove. */
  const requireHoldUncovered = (jobId: string, hold: DecisionHoldTriple | undefined, label: string): void => {
    if (hold === undefined) return;
    const covered = decisionHold(deps.ledger, jobId, hold);
    if (covered !== null) throw new AutopilotAdmissionRefusedError(`${covered} — the ${label} is left for LLM Silas`);
  };

  /** #680 M1: a lane whose implementer holds an open provider policy stop
   * takes no automatic writer. Refused with the named error, before any
   * durable request exists. */
  const requirePolicyNotStopped = (jobId: string, label: string): void => {
    assertNoProviderPolicyStop(deps.ledger, jobId, label);
  };

  /** #680 M1: escalate a policy-stopped lane once per stop: one
   * action-required card naming the stop and the exit, and a durable marker
   * so no later pass raises it again. */
  const escalatePolicyStoppedLane = (input: {
    readonly jobId: string;
    readonly agentId: string;
    readonly stopSeq: number;
    readonly ruleId: SilasAutopilotRuleId;
  }): void => {
    if (deps.ledger.latestJobEventByPayloadField(input.jobId, POLICY_STOPPED_LANE_EVENT, 'stop_seq', String(input.stopSeq)) !== null) return;
    const refusal = new ProviderPolicyStoppedError(input.jobId, input.agentId, input.stopSeq, 'directive or re-brief');
    deps.notifications.postIncident({
      kind: `${POLICY_STOPPED_LANE_EVENT}.${input.jobId}.${String(input.stopSeq)}`,
      routing: 'action-required',
      severity: 'error',
      title: `Lane ${input.jobId} is stopped by a provider policy refusal`,
      detail: `${refusal.message} Silas's autopilot sends this lane nothing more (rule ${input.ruleId}).`,
      agentId: input.agentId,
      dedupe: 'all',
    });
    deps.ledger.appendCustomEvent({
      kind: POLICY_STOPPED_LANE_EVENT,
      jobId: input.jobId,
      payload: { stop_seq: String(input.stopSeq), agent_id: input.agentId, rule_id: input.ruleId, source: AUTOPILOT_SOURCE },
    });
  };

  /** A directive-recovery/retirement hold the planner saw can land between
   * planning and this boundary (the pass awaits gh lookups and the review
   * preflight on earlier rows). `beginDirectiveIntent`/`beginRebriefIntent`
   * RELEASE open recovery holds, so a machine writer must refuse here rather
   * than silently release an owner/recovery fence. */
  const requireNoRecoveryHold = (jobId: string, label: string): void => {
    if (deps.ledger.hasOpenDirectiveRecoveryHold(jobId)) {
      throw new Error(`an open directive-recovery hold owns this lane — the ${label} is left for LLM Silas`);
    }
  };

  /** The post-supersession admission proof shared by directive and re-brief:
   * a hold or verification that took the lane while the supersession awaited
   * is a PROVEN no-effect refusal (nothing was prompted), so the durable
   * request fails by name instead of staying live for reconcile. */
  const supersedeAndProve = async (
    intent: { readonly requestId: string },
    input: { readonly jobId: string; readonly hold?: DecisionHoldTriple },
    label: string,
    writer: string,
  ): Promise<boolean> => {
    try {
      await deps.wave.clearLaneForWriter({ jobId: input.jobId, writer });
    } catch (error) {
      if (!(error instanceof ReviewSupersessionUnconfirmedError)) throw error;
      deps.ledger.failDirective({ requestId: intent.requestId, reason: `refused before any prompt: ${error.message}` });
      return false;
    }
    // Issue #243 F-H2/F-H3: re-prove family/basis coverage and verification
    // ownership AFTER the awaited lane supersession and before any
    // prompt/durable effect; the in-route `beforeWriterSideEffect` repeats
    // the coverage check at every post-pacing boundary.
    try {
      requireHoldUncovered(input.jobId, input.hold, label);
      requireNoUnsettledVerification(input.jobId, label);
    } catch (error) {
      deps.ledger.failDirective({ requestId: intent.requestId, reason: `refused before any prompt: ${String(error instanceof Error ? error.message : error)}` });
      return false;
    }
    return true;
  };

  /** Owner rules 3/5 writer admission: a live review whose candidate is
   * still current REFUSES the writer (the branch stays frozen until the
   * verdict); a review the gate admits is superseded only afterwards. The
   * autopilot's own refusal (a typed `ReviewInProgressError`) is rethrown
   * with the row's disposition named — the deterministic pass counts it as
   * a failed action and leaves the row for LLM Silas. */
  const requireWriterAdmissible = (jobId: string, label: string): void => {
    try {
      deps.wave.assertWriterAdmissible(jobId);
    } catch (error) {
      if (error instanceof ReviewInProgressError) {
        throw new Error(`a live review owns this lane — the ${label} is left for LLM Silas: ${error.message}`);
      }
      throw error;
    }
  };

  const resolveDiscoveryRemote = deps.resolveDiscoveryRemote ?? deps.resolveRemote;
  const sameOrigin = (left: RepoRef, right: RepoRef | null): boolean => right !== null &&
    normalizedHost(left.host) === normalizedHost(right.host) &&
    left.owner.toLowerCase() === right.owner.toLowerCase() && left.repo.toLowerCase() === right.repo.toLowerCase();

  const listOpenPrsForHead = async (input: {
    readonly repoPath: string;
    readonly branch: string;
    readonly skippedHosts?: ReadonlyMap<string, PrLookupFailureReason>;
  }): Promise<AutopilotPrLookup> => {
    // Do not consult the service-lifetime poll cache at a credential boundary.
    // Resolver faults retain the existing whole-pass failure semantics.
    const resolved = resolveDiscoveryRemote(input.repoPath);
    if (resolved === null) return { kind: 'refused', reason: 'unresolved-origin' };
    // A default HTTPS port is the same authority, not a new trusted host.
    const githubHost = normalizedHost(resolved.host);
    let github = false;
    try {
      const url = new URL(`https://${resolved.host}/`);
      github = isGitHubRemote(githubHost) && url.username === '' && url.password === '' && url.pathname === '/' &&
        url.search === '' && url.hash === '' && normalizedHost(url.host) === githubHost;
    } catch {
      // A malformed authority is never a supported provider.
    }
    const remote = github ? { ...resolved, host: githubHost } : resolved;
    if (!github && !isGitLabDiscoveryHost(remote.host)) return { kind: 'refused', reason: 'unsupported-origin' };
    // One host-wide failure earlier in the pass skips the host (a missing
    // glab skips every GitLab host) for the rest of the pass.
    const hostKey = `${github ? 'github' : 'gitlab'}:${normalizedHost(remote.host)}`;
    const skippedFor = input.skippedHosts?.get(hostKey) ?? (github ? undefined : input.skippedHosts?.get(ANY_GITLAB_HOST));
    if (skippedFor !== undefined) return { kind: 'refused', reason: 'skipped-origin', skippedFor };
    const origin: AutopilotOriginBinding = { repoPath: input.repoPath, repo: remote };
    const finish = (pulls: readonly { readonly number: number; readonly url: string }[]): AutopilotPrLookup =>
      sameOrigin(remote, resolveDiscoveryRemote(input.repoPath))
        ? { kind: 'found', pulls, origin }
        : { kind: 'refused', reason: 'changed-origin' };
    if (github) {
      let pulls: Awaited<ReturnType<GhApiPort['listPullsForHead']>>;
      try {
        pulls = await deps.gh.listPullsForHead({ repo: remote, head: input.branch });
      } catch (error) {
        // A throttled or hung host speaks for the host; anything else for the row.
        if (ghRateLimited(error)) return { kind: 'failed', provider: 'github', reason: 'rate-limit', skipKey: hostKey };
        if (error instanceof GhTimeoutError) return { kind: 'failed', provider: 'github', reason: 'timeout', skipKey: hostKey };
        return { kind: 'failed', provider: 'github', reason: 'read-failed' };
      }
      // Preserve the existing GitHub interpretation exactly. Re-resolution is
      // outside the provider catch: a resolver fault is not a read failure.
      return finish(pulls.filter((pull) => pull.state === 'open' && pull.url !== null)
        .map((pull) => ({ number: pull.number, url: pull.url as string })));
    }
    let result: Awaited<ReturnType<GitLabDeliveredPrReader>>;
    try {
      result = await (deps.gitlab ?? readGitLabDeliveredPrs)({ repo: remote, head: input.branch });
    } catch {
      // A broken transport or provider port must never leak exception text.
      return { kind: 'failed', provider: 'gitlab', reason: 'read-failed' };
    }
    if (result.kind === 'found') return finish(result.pulls);
    return { ...result, provider: 'gitlab', ...(HOST_WIDE_LOOKUP_FAILURES.has(result.reason)
      ? { skipKey: result.reason === 'glab-missing' ? ANY_GITLAB_HOST : hostKey } : {}) };
  };

  const registerPr = async (input: {
    readonly jobId: string;
    readonly url: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly hold?: DecisionHoldTriple;
    readonly origin?: AutopilotOriginBinding;
    readonly deliveredSeq?: number | null;
  }): Promise<void> => {
    requireNotStopping('PR registration');
    // The FINAL conditional mutation boundary (issue #243 R2-H5): re-prove
    // eligibility, ownership fences, the decision-hold coverage and the
    // absent link after every awaited lookup/admission seam. The service's
    // recordPr/setJobPr would otherwise overwrite a link a concurrent writer
    // landed while this decision was in flight.
    const job = deps.ledger.getJob(input.jobId);
    if (job === null) throw new Error(`job "${input.jobId}" not found`);
    const eligible = reviewEligible(deps.ledger, input.jobId);
    if (eligible !== null) throw new Error(eligible);
    if (job.prUrl !== null) throw new Error(`job "${input.jobId}" already carries a PR — refusing to overwrite the link`);
    const hold = input.hold ?? deliveredPrRegisterHold(deps.ledger, input.jobId);
    const fence = fencesHold(deps.ledger, input.jobId, hold);
    if (fence !== null) throw new Error(fence);
    requireNoUnsettledVerification(input.jobId, 'PR registration');
    const revisionFence = deliveredRevisionFence(deps.ledger, input.jobId);
    if (revisionFence !== null) throw new AutopilotAdmissionRefusedError(revisionFence);
    if (input.deliveredSeq !== undefined && (deps.ledger.latestJobEvent(input.jobId, 'job.delivered')?.seq ?? null) !== input.deliveredSeq) {
      throw new AutopilotAdmissionRefusedError('the delivery changed during PR discovery');
    }
    if (input.origin === undefined || !sameOrigin(input.origin.repo, resolveDiscoveryRemote(input.origin.repoPath))) {
      throw new AutopilotAdmissionRefusedError('the lane origin changed or is unproved — PR registration refused');
    }
    const linked = deps.dispatch.recordPr(input.jobId, input.url);
    deps.ledger.appendCustomEvent({
      kind: 'silas.pr-registered',
      jobId: input.jobId,
      payload: { url: linked.prUrl, ...autopilotReceiptFields(input.ruleId) },
    });
  };

  const triggerReview = async (input: {
    readonly jobId: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly sourceRoundId?: string;
    readonly targetRef?: string;
    readonly boundDeliveredSha?: string;
    readonly hold?: DecisionHoldTriple;
  }): Promise<ReviewTriggerOutcome | void> => {
    requireNotStopping('review request');
    // Issue #243 F-H2: an owner hold that arrived after planning must refuse
    // the review admission, not just the planner's initial read.
    requireHoldUncovered(input.jobId, input.hold, 'review request');
    let targetRef = input.targetRef;
    let boundDeliveredSha = input.boundDeliveredSha;
    if (input.sourceRoundId !== undefined) {
      // Re-prove the clean-abort proof at the request boundary exactly as the
      // HTTP endpoint does, and bind the ORIGINALLY proved head A (issue #243
      // R2-H4). A newer delivery B must never be re-read and bound under A's
      // abort provenance — the freeze guard then validates A, not B.
      const round = deps.ledger.getRound(input.sourceRoundId);
      const proof = deps.ledger.latestRoundEvent(input.sourceRoundId, 'round.perkins-incomplete');
      const reason = typeof proof?.payload === 'object' && proof.payload !== null
        ? (proof.payload as { reason?: unknown }).reason
        : null;
      const newestRound = deps.ledger.listRounds(input.jobId).at(-1);
      const deliveredEvent = deps.ledger.latestJobEvent(input.jobId, 'job.delivered');
      const sha = deliveredEvent === null ? null : deliveredTargetSha(deliveredEvent);
      if (
        round?.jobId !== input.jobId || round.status !== 'aborted' || newestRound?.id !== input.sourceRoundId ||
        sha === null || sha !== round.targetRef ||
        (reason !== 'service_restart' && reason !== 'service_restart_missing_review_lane')
      ) {
        throw new Error(
          'the clean-abort source round is not the latest service-restart abort on the unchanged delivered head — re-arm refused',
        );
      }
      if (input.targetRef !== undefined && input.targetRef !== sha) {
        throw new Error('the proved clean-abort head moved during admission — refusing to bind a different head');
      }
      targetRef = sha;
      boundDeliveredSha = sha;
    }
    const requestInput: ReviewRequestInput = {
      jobId: input.jobId,
      ...(targetRef === undefined ? {} : { targetRef }),
      ...(boundDeliveredSha === undefined ? {} : { boundDeliveredSha }),
      // Issue #243 F-H2/M2: the caller's LAST admission guard. The WaveRunner
      // invokes it after every awaited setup/probe step and immediately before
      // any admission effect — an owner hold (this family/basis) or a CI
      // observation that lands during the review preflight/capacity/final-probe
      // awaits refuses the arm rather than admitting stale work.
      finalAdmissionGuard: () => {
        requireHoldUncovered(input.jobId, input.hold, 'review request');
        if (input.ruleId === 'pr-review-trigger') {
          const delivered = deps.ledger.latestJobEvent(input.jobId, 'job.delivered');
          const deliveredSha = delivered === null ? null : deliveredTargetSha(delivered);
          const observation = latestCiObservation(deps.ledger, input.jobId);
          if (
            deliveredSha === null || observation === null || observation.malformed ||
            observation.sha !== deliveredSha || observation.status !== 'green'
          ) {
            throw new Error(
              'the newest CI observation on the delivered head is no longer usable green — review admission refused',
            );
          }
          // Issue #243 M2: the repository/PR binding is re-proved at the
          // FINAL post-await boundary too — a missing/wrong repository or a
          // missing/wrong pull never admits this lane.
          const job = deps.ledger.getJob(input.jobId);
          const lane = deps.worktrees
            .listWorktrees({ jobId: input.jobId })
            .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
          const remote = lane === undefined ? null : deps.resolveRemote(lane.path);
          if (remote !== null && observation.repo === null) {
            throw new Error('the newest CI observation carries no repository binding — review admission refused');
          }
          if (remote !== null && observation.repo !== `${remote.owner}/${remote.repo}`) {
            throw new Error('the newest CI observation was observed on a different repository — review admission refused');
          }
          if (job !== null && job.prUrl !== null) {
            const match = /\/([0-9]+)\/?$/u.exec(job.prUrl);
            const jobPr = match === null ? null : Number(match[1]);
            if (jobPr !== null && Number.isFinite(jobPr)) {
              if (observation.pr === null) {
                throw new Error('the newest CI observation carries no pull-request binding — review admission refused');
              }
              if (observation.pr !== jobPr) {
                throw new Error('the newest CI observation belongs to a different pull request — review admission refused');
              }
            }
          }
        }
      },
    };
    // Issue #243 R2-M1: await ADMISSION (the same await the HTTP endpoint
    // performs), never the long review turn. The suppression receipt lands
    // before this pass returns, so the recomputed digest no longer offers the
    // row and no fallback/model wake burns on an already-admitted round.
    let outcome: ReviewRequestOutcome;
    try {
      outcome = await deps.wave.requestReview(requestInput);
    } catch (error) {
      if (error instanceof BranchBusyError) {
        deps.ledger.appendCustomEvent({
          kind: 'silas.review-deferred',
          jobId: input.jobId,
          payload: {
            phase: error.phase,
            blockers: error.refusal().blockers,
            ...(input.sourceRoundId === undefined ? {} : { source_round_id: input.sourceRoundId }),
            ...autopilotReceiptFields(input.ruleId),
          },
        });
        return 'deferred';
      }
      throw error;
    }
    const armed = outcome.route === 'perkins';
    deps.ledger.appendCustomEvent({
      kind: armed ? 'silas.review-triggered' : 'silas.review-deferred',
      jobId: input.jobId,
      payload: {
        route: outcome.route,
        ...(armed && outcome.route === 'perkins' ? { round_id: outcome.round.id } : {}),
        // Issue #243 F-H5: the ARMED/FROZEN head, so #214's agreement read
        // can match a predicted bound head against the round's real target.
        ...(armed && outcome.route === 'perkins' ? { target_ref: outcome.round.targetRef } : {}),
        ...(input.sourceRoundId === undefined ? {} : { source_round_id: input.sourceRoundId }),
        ...autopilotReceiptFields(input.ruleId),
      },
    });
    // The long review turn stays backgrounded exactly as the endpoint's
    // tracked run does: the pass is bounded after admission.
    background('review turn', input.jobId, outcome.run);
    if (!armed) return 'deferred';
  };

  /** The native executor's deps for one accepted autopilot request. The
   * stop signal aborts a QUEUED admission wait so a stopped service never
   * starts this producer; it never claims cessation. */
  const acceptedDeps = (
    controller: AbortController,
    jobId: string,
    hold: DecisionHoldTriple | undefined,
    label: string,
  ): DirectiveProgressDeps => {
    const stop = deps.stopSignal;
    if (stop !== undefined) {
      if (stop.aborted) controller.abort();
      else stop.addEventListener('abort', () => controller.abort(), { once: true });
    }
    return {
      ledger: deps.ledger,
      registry: deps.registry,
      worktrees: deps.worktrees,
      notifications: deps.notifications,
      pendingProducerBlockers: deps.pendingProducerBlockers,
      signal: controller.signal,
      clearLaneForWriter: (input) => deps.wave.clearLaneForWriter(input),
      // F-H2/F-H3: re-proved at every post-wait writer boundary. A refusal
      // here precedes that boundary's prompt (#364): typed so the executor
      // can fail the request by name rather than leave it live for
      // reconcile. Only the named refusal is typed — a ledger fault while
      // re-proving is not a decision and propagates unchanged.
      beforeWriterSideEffect: () => {
        try {
          requireHoldUncovered(jobId, hold, label);
          requireNoUnsettledVerification(jobId, label);
        } catch (error) {
          if (error instanceof AutopilotAdmissionRefusedError) throw new DirectivePromptRefusedError(error.message, { cause: error });
          throw error;
        }
      },
      ...(deps.workerGate === undefined ? {} : { workerGate: deps.workerGate }),
      ...(deps.retrySettlement === undefined ? {} : { retrySettlement: deps.retrySettlement }),
      ...(deps.lessons === undefined ? {} : { lessons: deps.lessons }),
      ...(deps.parentTools === undefined ? {} : { parentTools: deps.parentTools }),
      ...(deps.observeBlindTurn === undefined ? {} : { observeBlindTurn: deps.observeBlindTurn }),
    };
  };

  const sendDirective = async (input: {
    readonly jobId: string;
    readonly directive: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly blockerFingerprint?: string;
    readonly sourceRoundId?: string;
    readonly conflictPrUrl?: string;
    readonly hold?: DecisionHoldTriple;
  }): Promise<void> => {
    // Owner rules 3/5 writer admission (issue #243 H1), checked in the SAME
    // synchronous tick as the durable intent below — the endpoint's own
    // gate. `clearLaneForWriter` supersedes unconditionally; it does NOT
    // establish permission, so a live review whose candidate is still
    // current must refuse the writer here (the row then stays for LLM
    // Silas). A review made obsolete by a pending material correction is
    // admitted by this same gate.
    requireNotStopping('directive');
    requirePolicyNotStopped(input.jobId, 'directive');
    requireWriterAdmissible(input.jobId, 'directive');
    requireNoUnsettledVerification(input.jobId, 'directive');
    requireHoldUncovered(input.jobId, input.hold, 'directive');
    requireNoRecoveryHold(input.jobId, 'directive');
    const conflict = input.ruleId === 'pr-conflict-rebase' ? gitLabConflictIntent({
      ledger: deps.ledger, worktrees: deps.worktrees, jobId: input.jobId,
      fingerprint: input.blockerFingerprint, conflictPrUrl: input.conflictPrUrl,
    }) : { refusal: null, binding: null };
    if (conflict.refusal !== null) throw new AutopilotAdmissionRefusedError(conflict.refusal.message);
    const begun = deps.ledger.beginDirectiveIntent({
      jobId: input.jobId,
      directive: input.directive,
      holder: 'silas-ops',
      ...(input.blockerFingerprint === undefined ? {} : { blockerFingerprint: input.blockerFingerprint }),
      ...(conflict.binding === null ? {} : { gitlabConflict: conflict.binding }),
      sourceContext: { ruleId: input.ruleId, sourceRoundId: input.sourceRoundId, source: AUTOPILOT_SOURCE },
    });
    // A replay of a live or consumed request starts nothing (the endpoint's
    // own rule); the autopilot mints no request id, so this is a defensive
    // guard against a double-start.
    if (!begun.created) return;
    const intent = begun.record;
    const controller = new AbortController();
    const releaseAdmission = deps.ledger.beginJobAdmission(input.jobId, `directive ${intent.requestId}`);
    const run = (async (): Promise<void> => {
      if (!(await supersedeAndProve(intent, input, 'directive', `directive ${intent.requestId}`))) return;
      await executeAcceptedDirective(acceptedDeps(controller, input.jobId, input.hold, 'directive'), intent.requestId);
    })().catch((error: unknown) => {
      // The native executor owns its own failure/reconcile bookkeeping; a
      // throw reaching here is a pre-admission or bookkeeping error. The
      // prompt may or may not have been handed to a worker: keep the request
      // live for reconciliation, never fabricate a no-effect failure.
      try {
        deps.ledger.recordDirectiveReconcile({
          requestId: intent.requestId,
          note: `post-admission bookkeeping error: ${String(error).slice(0, 300)}`,
        });
      } catch {
        // The ledger itself failed — the event log already carries what committed.
      }
      throw error;
    });
    background('directive', input.jobId, run);
    ownProducer(run, {
      operation: 'directive',
      jobId: input.jobId,
      ruleId: input.ruleId,
      requestRefs: [intent.requestId],
      // The worker identity is not yet known while the directive turn is
      // admitted/queued — reported honestly as null, never guessed.
      agentId: null,
    });
    run.finally(() => releaseAdmission()).catch(() => {});
  };

  const sendRebrief = async (input: {
    readonly jobId: string;
    readonly note: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly sourceRoundId: string;
    readonly hold?: DecisionHoldTriple;
  }): Promise<void> => {
    const job = deps.ledger.getJob(input.jobId);
    if (job === null) throw new Error(`job "${input.jobId}" not found`);
    // Owner rules 3/5 writer admission (issue #243 H1), in the SAME
    // synchronous tick as the durable request below — the endpoint's own
    // gate. The native executor supersedes the lane's reviews itself.
    requireNotStopping('re-brief');
    requirePolicyNotStopped(input.jobId, 're-brief');
    requireWriterAdmissible(input.jobId, 're-brief');
    requireNoUnsettledVerification(input.jobId, 're-brief');
    requireHoldUncovered(input.jobId, input.hold, 're-brief');
    requireNoRecoveryHold(input.jobId, 're-brief');
    // The durable request is written BEFORE any worker exists (restart-safe)
    // and carries the firing rule AND the autopilot source (issue #243 M3),
    // so the `silas.rebrief` receipt replays both. A different live writer
    // request refuses by name (LaneWriterConflictError) — a newer request is
    // never replaced by this one.
    const begun = deps.ledger.beginRebriefIntent({
      jobId: input.jobId,
      note: input.note,
      holder: 'silas-ops',
      sourceContext: { ruleId: input.ruleId, sourceRoundId: input.sourceRoundId, source: AUTOPILOT_SOURCE },
    });
    if (!begun.created) return;
    const intent = begun.record;
    const controller = new AbortController();
    const releaseAdmission = deps.ledger.beginJobAdmission(input.jobId, `rebrief ${intent.requestId}`);
    const run = (async (): Promise<void> => {
      if (!(await supersedeAndProve(intent, input, 're-brief', `rebrief ${intent.requestId}`))) return;
      await executeAcceptedDirective(acceptedDeps(controller, input.jobId, input.hold, 're-brief'), intent.requestId);
    })().catch((error: unknown) => {
      try {
        deps.ledger.recordDirectiveReconcile({
          requestId: intent.requestId,
          note: `post-admission bookkeeping error: ${String(error).slice(0, 300)}`,
        });
      } catch {
        // The ledger itself failed — the event log already carries what committed.
      }
      throw error;
    });
    background('re-brief', input.jobId, run);
    ownProducer(run, {
      operation: 'rebrief',
      jobId: input.jobId,
      ruleId: input.ruleId,
      requestRefs: [intent.requestId],
      // The fresh worker identity is not yet known while the re-brief turn is
      // admitted/queued — reported honestly as null, never guessed.
      agentId: null,
    });
    run.finally(() => releaseAdmission()).catch(() => {});
  };

  const releaseLane = async (input: {
    readonly jobId: string;
    readonly ruleId: SilasAutopilotRuleId;
    readonly hold?: DecisionHoldTriple;
    readonly preservationReference?: PreservationReference;
  }): Promise<void> => {
    requireNotStopping('sweep-ack release');
    const job = deps.ledger.getJob(input.jobId);
    if (job === null) throw new Error(`job "${input.jobId}" not found`);
    if (!isJobTerminal(job.status)) {
      throw new Error(`job "${input.jobId}" is ${job.status} — sweep-ack releases only terminal lanes`);
    }
    // Issue #243 F-H1: when the caller supplies an EXPLICIT preservation
    // reference it is resolved read-only BEFORE any release effect. A
    // non-reusable verdict (missing/tampered/escaping/foreign) refuses the
    // release with precise restoration guidance and retains the tree. The
    // explicit selector is recorded durably ONCE per record digest; the
    // reference never grants release by itself.
    if (input.preservationReference !== undefined) {
      const verdict = resolvePreservationReference({
        reference: input.preservationReference,
        jobId: input.jobId,
        expectedRepo: job.repo,
      });
      if (!verdict.reusable) {
        throw new Error(`preservation reuse refused: ${verdict.guidance ?? 'the supplied reference is not reusable'}`);
      }
      const already = deps.ledger.latestJobEventByPayloadField(input.jobId, 'silas.preservation-reuse', 'record_sha256', verdict.recordSha256);
      if (already === null) {
        deps.ledger.appendCustomEvent({
          kind: 'silas.preservation-reuse',
          jobId: input.jobId,
          payload: {
            record_sha256: verdict.recordSha256,
            verified_assets: verdict.verifiedAssets,
            ...autopilotReceiptFields(input.ruleId),
          },
        });
      }
    }
    const lane = deps.worktrees
      .listWorktrees({ jobId: input.jobId })
      .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    if (lane === undefined) throw new Error(`job "${input.jobId}" has no active job lane`);
    if (lane.jobId !== input.jobId) throw new Error(`lane "${lane.id}" does not belong to job "${input.jobId}"`);
    // Independent of the caller's coverage triple: use the selected lane's
    // job and its current terminal status immediately before the effect.
    const treeStands = laneTreeStands(lane.path);
    const durable = durableSweepAckHoldWhileTreeStands(deps.ledger, lane.jobId, lane.path);
    if (durable !== null) throw new Error(`an active decision (${durable.id}) indefinitely holds the job's lane release`);
    // Final mutation boundary (issue #243 R2-H1): re-prove the decision-hold
    // coverage immediately before the release, after every awaited seam. A
    // missing tree is only reconciled without removal, so sweep-ack coverage
    // does not block it.
    const covered = treeStands ? decisionHold(deps.ledger, input.jobId, input.hold ?? sweepAckHold(job)) : null;
    if (covered !== null) throw new Error(covered);
    const outstanding = deps.ledger.listChildWorkers({ jobId: input.jobId }).filter((child) => child.resultState === null);
    if (outstanding.length > 0) {
      throw new Error(
        `job "${input.jobId}" has ${outstanding.length} non-terminal child worker(s) — cancel them first`,
      );
    }
    const result: WorktreeSweepResult = await deps.worktrees.release({
      worktreeId: lane.id,
      // Issue #243 F-H1: the unattended autopilot release owes its
      // pre-removal proof (fresh required containment) BEFORE any forced
      // removal; the operator path keeps its own authority. Uncommitted
      // work is snapshotted by every release (#427), never refused; the
      // autopilot never discards submodule work.
      requireReleaseProofs: true,
      respectDurableSweepAckHold: true,
    });
    if (result.status !== 'swept') {
      // A paused release is a refusal, never an override: the pause-and-ask
      // rule stays absolute and no receipt is minted.
      throw new Error(`lane "${lane.id}" was paused for acknowledgement, not swept`);
    }
    deps.ledger.appendCustomEvent({
      kind: 'silas.lane-released',
      jobId: input.jobId,
      payload: {
        worktree_id: lane.id,
        by: 'silas',
        branch_disposition: result.branch,
        ...autopilotReceiptFields(input.ruleId),
      },
    });
  };

  return { listOpenPrsForHead, registerPr, triggerReview, sendDirective, sendRebrief, releaseLane, escalatePolicyStoppedLane, drain, pendingSnapshot };
}
