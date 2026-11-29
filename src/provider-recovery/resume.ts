import { capturePortLaneHandoff } from '../worktrees/handoff.js';
import { existsSync } from 'node:fs';
import type {
  LedgerApi,
  ProviderWaitRecord,
} from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import { freshReviewInput, holdsConversation, rebriefFreshMinion, ReviewInputUnavailableError } from '../dispatch/fix-directive.js';
import { renderRevisionContinuation, withRevisionContinuation } from '../dispatch/work-revision.js';
import { amendmentSupersessions, pendingMaterialAmendments } from '../review-inputs/amendments.js';
import type { DirectiveRegistry } from '../dispatch/fix-directive.js';
import type { WorktreePort } from '../dispatch/worktree-port.js';
import { blockedByOwnWallSettle } from './settle-attribution.js';
import { isJobTerminal } from '../ledger/states.js';
import type { SlotReArmPort } from './sensor.js';
import type { RetrySettlement } from '../runtime/pacing.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

class ProviderContinuationIneligibleError extends Error {
  override readonly name = 'ProviderContinuationIneligibleError';
}

/**
 * The GUARDED eligible-state transition (briefing acceptance 7): how a
 * recovered wait becomes one actual continuation. This is deliberately NOT
 * notification-ACK automation and NOT a bare respawn — every claim
 * rechecks approval, the current incident, step scope, other blockers,
 * existing actor/tool cessation, and routes the continuation through the
 * normal dispatch surface (resume + re-deliver on the same lane).
 *
 * Silas invokes this through the ops surface (`POST
 * /api/silas/provider-recovery/claim`); boot reconciliation and the digest
 * keep the lane visible until it is claimed. One wait claims ONE
 * continuation; fan-out happens only after actual model progress, through
 * the same normal dispatch surfaces (the resident budget stays owned by
 * the cap lane — no second capacity counter here).
 */

export interface RecoveryClaimDeps {
  readonly registry: DirectiveRegistry;
  readonly ledger: LedgerApi;
  readonly worktrees: WorktreePort;
  readonly slotReArm?: SlotReArmPort;
  readonly log?: Log;
  /** Provider pacing: the bounded settlement of an automatic rate-limit
   * retry covering the resumed turn (supervisor-backed in production). The
   * #339 settle-scan MUST run after those retry turns settle, or a prohibited
   * read performed by a retry lands after the scan and is never observed.
   * Wired by the service exactly like the boot re-brief path; absent = no
   * interlock. */
  readonly retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  /** Issue #339: observe the resumed continuation session's tool access so a
   * prohibited read during a resume invalidates blind coverage. Wired by the
   * service to `DispatchService.observeBlindSession`; absent = no observation. */
  readonly observeBlindTurn?: (jobId: string, sessionFile: string | null) => void;
  /** #427: restores the job's slim lanes before the continuation's prompt
   * (the restore every other minion turn gets from the worker gate). This
   * path takes no worker slot by design (no second capacity counter, see
   * above), so it calls the restore directly; wired by the service to
   * `laneLifecycleHooks().beforeContinuation`, whose `WorktreeManager.
   * ensureReady` never rejects and whose stop (the service's) ends a running
   * setup. `'stopped'`: the service is stopping, so the continuation
   * neither spawns nor prompts, and its claim is released (the wait is
   * recovered-pending again) for the next start to replay. */
  readonly ensureReady?: (jobId: string) => Promise<'ready' | 'stopped'>;
}

/** The fresh provider-recovery worker's contract half: the effective
 * contract, the interrupted turn's prompt, and — when a correction is still
 * undelivered — a reminder that the lane waits for its revision. */
function freshBriefing(
  contract: string | null,
  continuationPrompt: string | null,
  revision: { readonly required: number; readonly delivered: number },
): string | null {
  const parts = [
    ...(contract !== null ? [contract] : []),
    ...(continuationPrompt !== null && continuationPrompt.trim() !== ''
      ? [`INTERRUPTED TURN'S PROMPT (continue it):\n${continuationPrompt}`] : []),
    ...(revision.required > revision.delivered
      ? [`CONTRACT REVISION ${revision.required} is approved but undelivered: implement every effective material ` +
        `amendment above; the lane is reviewed only after a delivery carries contract revision ${revision.required}.`]
      : []),
  ];
  return parts.length === 0 ? null : parts.join('\n\n');
}

/** A continuation failure leaves the lane honestly non-working: when this
 * claim re-opened (or kept) the lane `working`, block it with a note so the
 * board and the digest never show an active lane nobody is driving (#160).
 * Owner holds, review windows, and terminal states stay exactly as they
 * are — the error events already carry the failure either way. */
function blockReopenedLane(
  ledger: Pick<LedgerApi, 'getJob' | 'setJobStatus' | 'noteJob'>,
  jobId: string | null,
  note: string,
): void {
  if (jobId === null) return;
  const job = ledger.getJob(jobId);
  if (job === null || job.status !== 'working') return;
  ledger.setJobStatus(jobId, 'blocked');
  ledger.noteJob(jobId, note.slice(0, 300));
}

export type RecoveryClaimResult =
  | { readonly outcome: 'continued'; readonly waitId: string; readonly minionId: string; readonly path: 'resumed' | 'redispatched' }
  | { readonly outcome: 'rearmed'; readonly waitId: string; readonly agentId: string }
  | { readonly outcome: 'skipped'; readonly waitId: string; readonly why: string }
  | { readonly outcome: 'not-found'; readonly waitId: string }
  | { readonly outcome: 'not-recovered'; readonly waitId: string; readonly status: string };

/**
 * Claim one recovered wait and start its continuation. Every guard throws
 * nothing — a skipped claim is a recorded, visible outcome.
 */
export async function claimProviderRecoveryContinuation(
  deps: RecoveryClaimDeps,
  waitId: string,
  by: string,
): Promise<RecoveryClaimResult> {
  const wait = deps.ledger.getProviderWait(waitId);
  if (wait === null) return { outcome: 'not-found', waitId };
  if (wait.status !== 'recovered-pending') {
    return { outcome: 'not-recovered', waitId, status: wait.status };
  }
  if (wait.waiterKind === 'silas-slot') {
    return claimSilasSlot(deps, wait, by);
  }
  return claimJobMinion(deps, wait, by);
}

/** The Silas logical slot: guarded owned re-arm of the SAME slot only. */
function claimSilasSlot(
  deps: RecoveryClaimDeps,
  wait: ProviderWaitRecord,
  by: string,
): RecoveryClaimResult {
  if (deps.slotReArm === null || deps.slotReArm === undefined) {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', {
      why: 'silas slot not hosted',
      by,
    });
    return { outcome: 'skipped', waitId: wait.id, why: 'silas slot not hosted' };
  }
  if (wait.agentId === null) {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'no agent bound to the slot wait', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'no agent bound to the slot wait' };
  }
  const rearmed = deps.slotReArm.ownedProviderReArm(wait.agentId, wait.id);
  if (!rearmed) {
    // The slot is no longer in the recorded provider-stop state (owner
    // re-armed it, or another claimant already settled this wait): settle
    // only when this wait is not ALREADY terminal — otherwise the loser of
    // a concurrent claim must not throw, it just reports the settled state.
    const current = deps.ledger.getProviderWait(wait.id);
    if (current !== null && (current.status === 'claimed' || current.status === 'superseded' || current.status === 'cancelled')) {
      return { outcome: 'skipped', waitId: wait.id, why: 'slot no longer provider-stopped (wait already settled)' };
    }
    deps.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'slot no longer provider-stopped', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'slot no longer provider-stopped' };
  }
  deps.ledger.appendCustomEvent({
    kind: 'provider.recovery-claimed',
    agentId: wait.agentId,
    payload: { wait_id: wait.id, waiter: 'silas-slot', by, admission: 'rearmed' },
  });
  deps.ledger.setProviderWaitStatus(wait.id, 'claimed', { why: 'slot re-armed', by });
  return { outcome: 'rearmed', waitId: wait.id, agentId: wait.agentId };
}

/** A job-minion wait: resume the interrupted session on the same lane,
 * re-delivering the saved continuation reference (or a recovery directive
 * when the interrupted prompt could not be captured). */
async function claimJobMinion(
  deps: RecoveryClaimDeps,
  wait: ProviderWaitRecord,
  by: string,
): Promise<RecoveryClaimResult> {
  // Guard 1 — the job is still approved, unfinished, and un-blocked.
  // `parked` is always an explicit owner hold. A `blocked` status cancels
  // UNLESS the ledger attributes the block to this wait's own failing turn
  // (the dispatch settle raced the wait — r4 directive): that block IS this
  // provider blocker's settlement and must not strand the recovery.
  const job = wait.jobId !== null ? deps.ledger.getJobWithBriefing(wait.jobId) : null;
  // Terminal housekeeping is not a continuation or a hold releaser.
  if (job === null || isJobTerminal(job.status)) {
    // Truthful reason per terminal state: a discarded (`binned`) lane is
    // cancelled, never reported as completed.
    const why = job === null ? 'job missing' : `job is ${job.status} — no continuation`;
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why, by });
    return { outcome: 'skipped', waitId: wait.id, why };
  }
  // A live hold preserves parked/blocked evidence without permitting work.
  if (deps.ledger.hasOpenDirectiveRecoveryHold(job.id)) {
    return { outcome: 'skipped', waitId: wait.id,
      why: 'directive retirement hold requires a fresh accepted directive or re-brief' };
  }
  if (job.status === 'parked') {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'job parked (owner/ops hold)', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'job parked (owner/ops hold)' };
  }
  if (
    job.status === 'blocked' &&
    !blockedByOwnWallSettle(deps.ledger, { jobId: wait.jobId, agentId: wait.agentId })
  ) {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'job blocked (owner/ops hold)', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'job blocked (owner/ops hold)' };
  }
  if (deps.ledger.listPendingDirectives({ jobId: job.id, states: ['dispatching', 'admitted'] }).length > 0 ||
      deps.ledger.listPendingRebriefs({ jobId: job.id }).length > 0 || deps.ledger.listJobAdmissions(job.id).length > 0) {
    return { outcome: 'skipped', waitId: wait.id, why: 'a fresh producer already owns the lane' };
  }
  if (deps.ledger.providerWaitRetirementIdentity(wait) !== 'current') {
    return { outcome: 'skipped', waitId: wait.id, why: 'provider wait predates or lacks the fresh retirement handoff identity' };
  }
  // Guard 2 — this waiter is a member of a still-open recovery BATCH
  // (r1 #7: shared recoveries bind every matching waiter; membership is by
  // the batch id stamped on the wait, not per-generation marker equality).
  const pending =
    wait.recoveryBatchId !== null
      ? deps.ledger.getPendingProviderRecoveryById(wait.recoveryBatchId)
      : deps.ledger.getPendingProviderRecovery(wait.routeKey, wait.incidentGeneration);
  if (pending === null) {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'recovery evidence no longer current', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'recovery evidence no longer current' };
  }
  // Guard 3 — the stopped actor ceased; no live replacement owns the lane.
  if (wait.agentId !== null && deps.registry.getHandle(wait.agentId) !== null) {
    deps.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'original actor is live again', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'original actor is live again' };
  }
  // A replacement must be a live IMPLEMENTER (Gru ruling 2026-09-29 +
  // #161 union): a newer review-only session or tracked child is not the
  // lane's writer — listImplementerMinions applies the exclusions. A
  // waiter without a job id has no replacement semantics at all.
  const replacement = wait.jobId !== null
    ? deps.ledger
        .listImplementerMinions(wait.jobId)
        .find(
          (agent) =>
            agent.id !== wait.agentId &&
            agent.createdAt >= wait.createdAt &&
            deps.registry.getHandle(agent.id) !== null,
        )
    : undefined;
  if (replacement !== undefined) {
    deps.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'a live replacement minion owns the lane', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'a live replacement minion owns the lane' };
  }
  // Guard 4 — the lane still exists (its worktree was not swept).
  const lane = deps.worktrees
    .listWorktrees({ jobId: wait.jobId ?? undefined })
    .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
  if (lane === undefined) {
    deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'job lane swept — nothing to resume into', by });
    return { outcome: 'skipped', waitId: wait.id, why: 'job lane swept — nothing to resume into' };
  }

  capturePortLaneHandoff(deps.worktrees, lane)();
  // One continuation: resume the interrupted session when it still exists,
  // otherwise a fresh worker on the same lane (rebrief machinery). A review
  // job's session is resumed only when its transcript holds a conversation:
  // an empty or header-only file opens as a new, empty session.
  const recordedSession =
    wait.sessionFile !== null && wait.sessionFile !== '' && existsSync(wait.sessionFile)
      ? wait.sessionFile
      : null;
  const resumeFile = recordedSession !== null && job.deliverable === 'review' && !holdsConversation(recordedSession) ? null : recordedSession;
  // A fresh reviewer's recorded input is resolved before the claim: one that
  // cannot be re-delivered cancels the wait by name, with nothing claimed,
  // re-opened or spawned. Any other fault (git unreadable) leaves the wait
  // for the next pass.
  if (resumeFile === null) {
    try {
      freshReviewInput(deps.ledger, job.id, lane.path);
    } catch (error) {
      if (!(error instanceof ReviewInputUnavailableError)) {
        deps.log?.('error', 'provider continuation deferred — the fresh reviewer input could not be read', { wait_id: wait.id, job: wait.jobId, error: String(error) });
        return { outcome: 'skipped', waitId: wait.id, why: `fresh reviewer input could not be read: ${String(error)}` };
      }
      const why = `fresh reviewer input unavailable: ${error.message}`;
      deps.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why, by });
      deps.ledger.appendCustomEvent({ kind: 'provider.continuation-failed', jobId: wait.jobId, agentId: wait.agentId,
        payload: { wait_id: wait.id, by, stage: 'input', error: String(error).slice(0, 300) } });
      blockReopenedLane(deps.ledger, wait.jobId, `provider recovery continuation refused: ${why}`);
      deps.log?.('error', 'provider continuation refused — the fresh reviewer input cannot be re-delivered', { wait_id: wait.id, job: wait.jobId, error: String(error) });
      return { outcome: 'skipped', waitId: wait.id, why };
    }
  }
  const continuationPrompt = wait.continuation?.promptText ?? null;
  const note =
    continuationPrompt !== null && continuationPrompt.trim() !== ''
      ? `Provider ${wait.provider} recovered. The interrupted turn's prompt is re-delivered below.`
      : `Provider ${wait.provider} recovered. The interrupted turn's prompt could not be recovered — continue the briefing.`;
  // Owner rule 4: an approved material amendment the lane has not delivered
  // travels with ANY turn that resumes it — the interrupted turn must not
  // keep working from pre-amendment instructions. (This turn records no
  // delivery, so the review fence still waits for a revision-stamped one.)
  const revisionState = deps.ledger.workRevisionState(job.id);
  const amendments = deps.ledger.listJobAmendments(job.id);
  const pendingCorrection = revisionState.required > revisionState.delivered
    ? renderRevisionContinuation({
      jobId: job.id,
      revision: revisionState.required,
      deliveredRevision: revisionState.delivered,
      pending: pendingMaterialAmendments(amendments, revisionState.delivered, revisionState.required),
      supersededBy: amendmentSupersessions(amendments),
      receipt: false,
    })
    : '';
  // r1 #10 (phase3 item 5): ATOMIC claim-BEFORE-spawn. Compare-and-set
  // recovered-pending → claimed; concurrent claimants and replays lose
  // here, before any prompt or spawn side effect can duplicate.
  const claimed = deps.ledger.claimProviderWaitAtomic(wait.id, {
    by,
    path: resumeFile !== null ? 'resumed' : 'redispatched',
  });
  if (!claimed) {
    return { outcome: 'skipped', waitId: wait.id, why: 'recovery already claimed (concurrent claimant or replay)' };
  }
  deps.ledger.appendCustomEvent({
    kind: 'provider.recovery-claimed',
    jobId: wait.jobId,
    agentId: wait.agentId,
    payload: { wait_id: wait.id, waiter: 'job-minion', by, path: resumeFile !== null ? 'resumed' : 'redispatched' },
  });
  if (job.status === 'blocked') {
    // Wall-attributed block (Guard 1): the continuation re-opens the lane,
    // mirroring the Silas follow-through re-open for delivered/in-review
    // lanes. Without it the resumed lane would stay blocked and could
    // never settle a later delivery.
    deps.ledger.setJobStatus(job.id, 'working');
    deps.ledger.noteJob(job.id, 'provider recovery: lane re-opened after a wall-settled block');
  }
  // This reservation fences binning during asynchronous spawn/turn work;
  // the durable claimed wait itself remains historical after settlement.
  const releaseContinuation = deps.ledger.beginProviderContinuation(wait.id, job.id);
  const admitted = { recorded: false };
  let releaseAllowed = true;
  let result: Awaited<ReturnType<typeof rebriefFreshMinion>>;
  let stopped = false;
  try {
    // A slim lane gets its setup back before the continuation runs in it
    // (#427). The claim above already makes the lane busy, so no slim can
    // run again before the prompt; a failed restore is recorded by the
    // restore itself and the continuation proceeds. A service stop ends
    // the restore and the continuation with it: nothing spawns or prompts
    // during shutdown.
    if (deps.ensureReady !== undefined) {
      try {
        stopped = (await deps.ensureReady(job.id)) === 'stopped';
      } catch (error) {
        deps.log?.('error', 'lane restore before a provider continuation failed; the continuation proceeds', { wait_id: wait.id, job: job.id, error: String(error) });
      }
    }
    if (stopped) {
      // Nothing spawned or prompted: the claim is handed back, so the next
      // start replays the continuation (#427).
      const released = deps.ledger.releaseProviderWaitClaim(wait.id, { by, why: 'the service stopped before the continuation spawned' });
      deps.ledger.appendCustomEvent({ kind: 'provider.continuation-released', jobId: wait.jobId, agentId: wait.agentId, payload: { wait_id: wait.id, by, released } });
      deps.log?.('info', 'provider continuation not started — the service is stopping; the claim is released for the next start to replay', { wait_id: wait.id, job: wait.jobId, released });
      return { outcome: 'skipped', waitId: wait.id, why: released
        ? 'the service stopped before the continuation spawned (claim released; the next start replays it)'
        : 'the service stopped before the continuation spawned (the claim could not be released)' };
    }
    result = await rebriefFreshMinion({
      registry: deps.registry,
      ledger: deps.ledger,
      worktrees: deps.worktrees,
      jobId: wait.jobId as string,
      note,
      // A resumed session keeps its context: the interrupted prompt plus the
      // pending amendments. A FRESH session reads the effective contract
      // (owner rule 4) — which already carries every amendment — and the
      // interrupted prompt it continues; a fresh blind reviewer also gets
      // its admitted input from rebriefFreshMinion.
      briefing: resumeFile !== null
        ? withRevisionContinuation(continuationPrompt ?? job.briefing ?? '', pendingCorrection) || null
        : freshBriefing(deps.ledger.effectiveContract(job.id)?.text ?? job.briefing, continuationPrompt, revisionState),
      ...(resumeFile !== null ? { resumeFile } : {}),
      ...(deps.retrySettlement !== undefined ? { retrySettlement: deps.retrySettlement } : {}),
      ...(deps.observeBlindTurn !== undefined ? { observeBlindTurn: deps.observeBlindTurn } : {}),
      beforeTurnSideEffect: () => {
        // A hold or terminal disposition may land during the awaited
        // worker gate/spawn. Never prompt the replacement against it;
        // rebriefFreshMinion disposes a spawned handle on refusal.
        const current = deps.ledger.getJob(job.id);
        if (current === null || isJobTerminal(current.status) || current.status === 'parked' || current.status === 'blocked' ||
            deps.ledger.hasOpenDirectiveRecoveryHold(job.id) ||
            deps.ledger.providerWaitRetirementIdentity(wait) !== 'current' ||
            deps.ledger.listPendingDirectives({ jobId: job.id, states: ['dispatching', 'admitted'] }).length > 0 ||
            deps.ledger.listPendingRebriefs({ jobId: job.id }).length > 0 ||
            deps.ledger.listJobAdmissions(job.id).some((kind) => kind !== `provider continuation ${wait.id}`)) {
          throw new ProviderContinuationIneligibleError(`provider continuation refused — authority changed for job "${job.id}" (${current?.status ?? 'missing'})`);
        }
      },
      onSpawned: (worker) => {
        // Record ACTUAL admission (the turn really starting) separately from
        // this claim/delivery — a delivered event alone is not proof.
        const handle = deps.registry.getHandle(worker.id);
        if (handle === null) return;
        handle.subscribe((event) => {
          if (event.type === 'turn_start' && !admitted.recorded) {
            admitted.recorded = true;
            deps.ledger.appendCustomEvent({
              kind: 'provider.continuation-admitted',
              jobId: wait.jobId,
              agentId: worker.id,
              payload: { wait_id: wait.id, by },
            });
          }
        });
      },
    });
  } catch (error) {
    const authorityChanged = error instanceof ProviderContinuationIneligibleError;
    const cleanupUnknown = error instanceof Error && error.cause instanceof ProviderContinuationIneligibleError;
    if (authorityChanged || cleanupUnknown) {
      // Refusal is not a failure of the newer job. A disposal exception
      // leaves genuine unknown ownership: retain both its reservation and
      // unproven claimed debt rather than inventing a cessation receipt.
      releaseAllowed = !cleanupUnknown;
      deps.ledger.appendCustomEvent({ kind: 'provider.continuation-failed', jobId: wait.jobId, agentId: wait.agentId,
        payload: { wait_id: wait.id, by, stage: cleanupUnknown ? 'cleanup' : 'authorization', error: String(error).slice(0, 300) } });
      deps.log?.(cleanupUnknown ? 'error' : 'info', cleanupUnknown
        ? 'provider continuation cleanup unknown — ownership retained; stop the returned minion before reconciliation'
        : 'provider continuation authority changed — saved prompt not delivered', { wait_id: wait.id, job: wait.jobId, error: String(error) });
      return { outcome: 'skipped', waitId: wait.id, why: cleanupUnknown
        ? 'continuation cleanup unknown after atomic claim (ownership retained; no automatic replay)'
        : 'continuation authority changed after atomic claim (recorded; no automatic replay)' };
    }
    // The claim won but the spawn/continuation failed DETERMINISTICALLY.
    // Never blind-retry (crash/ambiguous delivery must be reconciled, not
    // replayed): keep the claim as the durable record and surface it.
    const detail = String(error).slice(0, 300);
    deps.ledger.appendCustomEvent({
      kind: 'provider.continuation-failed',
      jobId: wait.jobId,
      agentId: wait.agentId,
      payload: { wait_id: wait.id, by, stage: 'spawn', error: detail },
    });
    // The same durable non-success visibility as every other failed minion
    // turn (#160): a lane whose continuation failed is not working — it
    // blocks with the error on the record for Silas follow-through.
    deps.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: wait.jobId,
      payload: { agentId: wait.agentId, error: detail },
    });
    blockReopenedLane(deps.ledger, wait.jobId, `provider recovery continuation failed: ${detail}`);
    deps.log?.('error', 'provider recovery continuation failed after atomic claim — stranded claim recorded, no replay', {
      wait_id: wait.id,
      job: wait.jobId,
      error: String(error),
    });
    return { outcome: 'skipped', waitId: wait.id, why: 'continuation spawn failed after atomic claim (recorded; no automatic replay)' };
  } finally {
    if (releaseAllowed) releaseContinuation();
  }
  // Guarded continuation turn truth (#160): a prompt that settles with an
  // in-band runtime error was admitted but is NOT a continuation. The atomic
  // claim stays the durable record (never replayed automatically); the
  // failure is surfaced where the digest and settle attribution see it.
  // A delivery must never be minted from a settled-but-failed turn.
  if (result.outcome === 'error') {
    const detail = result.error ?? 'runtime settled the continuation turn with an in-band error';
    deps.ledger.appendCustomEvent({
      kind: 'provider.continuation-failed',
      jobId: wait.jobId,
      agentId: result.minionId,
      payload: { wait_id: wait.id, by, stage: 'turn', error: detail.slice(0, 300) },
    });
    deps.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: wait.jobId,
      payload: { agentId: result.minionId, error: detail },
    });
    blockReopenedLane(deps.ledger, wait.jobId, `provider recovery continuation failed in-band: ${detail.slice(0, 200)}`);
    deps.log?.('error', 'provider recovery continuation settled with an in-band error — claim kept, no delivery', {
      wait_id: wait.id,
      job: wait.jobId,
      minion: result.minionId,
      error: detail,
    });
    return {
      outcome: 'skipped',
      waitId: wait.id,
      why: 'continuation turn settled with an in-band error (recorded; no automatic replay)',
    };
  }
  // Awaited terminal evidence for this exact claim, not a fabricated job
  // delivery. Historical claims with this receipt no longer own a writer.
  deps.ledger.appendCustomEvent({ kind: 'provider.continuation-completed', jobId: wait.jobId,
    agentId: result.minionId, payload: { wait_id: wait.id, by } });
  deps.log?.('info', 'provider recovery continuation started', {
    wait_id: wait.id,
    job: wait.jobId,
    minion: result.minionId,
    path: resumeFile !== null ? 'resumed' : 'redispatched',
  });
  return {
    outcome: 'continued',
    waitId: wait.id,
    minionId: result.minionId,
    path: resumeFile !== null ? 'resumed' : 'redispatched',
  };
}
