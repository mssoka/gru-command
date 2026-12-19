import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import type { LedgerApi } from '../ledger/api.js';
import { DIRECTIVE_RECOVERY_CARD_PREFIX, LIVE_DIRECTIVE_STATES, directiveRecoveryCardIdentity, directiveRecoveryIdentityLine, isDirectiveTerminal, readGitLabConflictBinding } from '../ledger/directives.js';
import { isJobTerminal } from '../ledger/states.js';
import { DirectiveCheckpointError, classifyDeadDirectiveTurn, describeDeadTurn, directiveProducerLockBlocker, directiveSessionLockBlocker, inspectDirectiveAdmission, inspectDirectiveCheckpoint, inspectDirectiveProducers, readDirectiveBinding, readDirectiveCompletion, readDirectiveSessionHeader, type DirectiveCheckpoint, type DirectiveProducer, type DirectiveTurnIdentity } from '../runtime/directive-checkpoint.js';
import type { AgentHandle, NativeAgentTool } from '../runtime/types.js';
import type { PacingGate, PacingLease, RetrySettlement } from '../runtime/pacing.js';
import { lineSafeLiteral, shownText } from './line-safe.js';
import { assertNoProviderPolicyStop, DirectiveDispatchDeferredError, DirectivePromptRefusedError, flipJobToWorking, freshReviewInput, ProviderPolicyStoppedError, recordFollowUpDelivery, renderRebriefPrompt, routeFixDirectiveToMinion, type DirectiveRegistry } from './fix-directive.js';
import { taskProfileSpawnOptions } from '../game-dev.js';
import { isAdmittedBlind } from './blind-review.js';
import { observePendingRebriefs, postRecoveryIncident, type RecoveryNotifications } from './rebrief-recovery.js';
import type { WorktreeLane, WorktreePort } from './worktree-port.js';
import type { LessonsReferencePort } from '../lessons/types.js';
import { resolveGitCommit } from './perkins-review/artifacts.js';
import { surfaceRecoveryOwnerTransfer } from './recovery-owner.js';
import { gitLabConflictIntent } from './silas-autopilot.js';

export interface DirectiveProgressDeps {
  readonly ledger: LedgerApi;
  readonly registry: DirectiveRegistry;
  readonly worktrees: WorktreePort;
  readonly notifications: RecoveryNotifications;
  /** `awaitedChildren`: the child workers a turn that ends as a wait for
   * them leaves running (#161 later turns); they do not fence it. */
  readonly pendingProducerBlockers: (jobId: string, currentNative?: { readonly handle: AgentHandle; readonly producer: DirectiveProducer }, awaitedChildren?: ReadonlySet<string>) => readonly string[];
  readonly signal: AbortSignal;
  readonly workerGate?: PacingGate;
  readonly retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  readonly parentTools?: (agentId: string) => readonly NativeAgentTool[];
  readonly lessons?: LessonsReferencePort;
  readonly observeBlindTurn?: (jobId: string, sessionFile: string | null) => void;
  /** Job-admission kinds owned by the calling service that legitimately span this directive (e.g. an owner-approved property repair allocation). */
  readonly ownAdmissionKinds?: readonly string[];
  readonly clearLaneForWriter?: (input: { readonly jobId: string; readonly writer: string }) => Promise<unknown>;
  /** Issue #243 F-H2/F-H3: an optional caller re-proof (owner hold, verification
   * ownership) run at every post-wait writer admission boundary inside the
   * route. A throw refuses BEFORE any prompt/durable effect. */
  readonly beforeWriterSideEffect?: () => void;
}
/** `absorbAmendments` (#632) is for the admitted turn's own boundaries — its
 * tool fence, its end and its completion bookkeeping: additive amendments
 * accepted while it runs do not refuse it. The ledger decides whether it
 * applies: only once the request has its native admission and while this
 * process still holds its own `directive <request>` admission, which a crash
 * continuation (`directive recovery <request>`) never does. */
function check(deps: DirectiveProgressDeps, identity: DirectiveTurnIdentity, absorbAmendments = false): void {
  if (deps.signal.aborted) throw new DirectiveCheckpointError('service stopping — directive recovery cancelled');
  deps.ledger.assertDirectiveAuthority(identity, { absorbAmendments });
}
export { DirectivePromptRefusedError };

/** #364: an admission refusal fails the request by name only when nothing
 * can have reached the minion — no native admission was bound this turn,
 * the refusal is the ONLY failure (every cleanup settled), and no prepared
 * producer outlives it (none was prepared, or it proved cessation; an
 * unreadable cessation is unproven). Anything else stays live for
 * reconciliation. Returns the reason it is NOT a no-effect, or null. */
export function promptRefusalUnproven(input: {
  readonly error: unknown;
  readonly failures: number;
  readonly admitted: boolean;
  readonly prepared: Pick<AgentHandle, 'id' | 'cessationEvidence'> | undefined;
}): string | null {
  if (!(input.error instanceof DirectivePromptRefusedError)) return 'not an admission refusal';
  if (input.failures !== 1) return 'a cleanup also failed';
  if (input.admitted) return 'a native admission was already bound';
  if (input.prepared === undefined) return null;
  let evidence: string | undefined;
  try { evidence = input.prepared.cessationEvidence?.(); } catch (error) { evidence = `unreadable: ${boundedErrorText(error)}`; }
  return evidence === 'ceased' ? null : `prepared producer ${input.prepared.id} has not proven cessation (${evidence ?? 'no cessation evidence'})`;
}

/** An error as ledger-safe text: one JSON literal of at most 200 characters
 * (line breaks, controls and bidi overrides escaped; cut on a code point),
 * even when the error cannot print. */
function boundedErrorText(error: unknown): string {
  let text: string;
  // Name and message are read apart: one that cannot print never costs the
  // other; a missing or non-string name reads as Error.
  const field = (read: () => unknown): string | null => { try { const value = read(); return typeof value === 'string' ? value : null; } catch { return null; } };
  let isError = false;
  try { isError = error instanceof Error; } catch { isError = false; }
  if (isError) {
    const name = field(() => (error as Error).name) || 'Error';
    const message = field(() => (error as Error).message);
    text = message === null ? `${name} (its message cannot be printed)` : message === '' ? name : `${name}: ${message}`;
  } else {
    try { text = String(error); } catch { text = 'an error that cannot be printed'; }
  }
  const literal = lineSafeLiteral(text);
  if (literal.length <= 200) return literal;
  // Escaping grows a character up to twelve-fold (an astral one becomes two
  // \uXXXX escapes): shrink until the cut fits. The cut is on code points,
  // before escaping, so an escaped pair is never split.
  const points = [...text];
  let count = Math.min(points.length, 198);
  let cut = lineSafeLiteral(points.slice(0, count).join(''));
  while (cut.length > 199) {
    count = Math.max(0, Math.min(count - 1, Math.floor((count * 199) / cut.length)));
    cut = lineSafeLiteral(points.slice(0, count).join(''));
  }
  return `${cut.slice(0, -1)}…"`;
}

/** The target minion's runtime cannot host a native directive at all. Raised
 * before any target binding, header read or prompt — positive no-effect. */
class DirectiveRuntimeUnsupportedError extends DirectiveCheckpointError {
  constructor(message: string) { super(message); this.name = 'DirectiveRuntimeUnsupportedError'; }
}
/** A session without native admission/producer attestation (a claude-code
 * session with no GC session header, or with ambient MCP tools the host
 * cannot fence — #424) must be refused before the target is bound: a bound
 * target whose producer journal can never exist leaves cessation UNKNOWN
 * forever, turning a declared gap into an owner-only stop. */
function assertNativeDirectiveRuntime(handle: AgentHandle): asserts handle is AgentHandle & {
  readonly sessionFile: string;
  readonly prepareDirectiveProducer: NonNullable<AgentHandle['prepareDirectiveProducer']>;
} {
  if (handle.sessionFile === null || handle.inspectDirective === undefined || handle.prepareDirectiveProducer === undefined) {
    throw new DirectiveRuntimeUnsupportedError(
      `minion ${handle.id} runs in a session that cannot attest native directive admission or producer ownership ` +
        '(for claude-code: a session with no GC session header, or one that loads ambient MCP tools the host cannot fence); ' +
        'Silas directives and re-briefs need a session that can attest them',
    );
  }
}
interface CleanupOwner {
  readonly identity: DirectiveTurnIdentity;
  readonly handle: AgentHandle;
  readonly producerStartSeq?: number;
  readonly unknownRequired: boolean;
  baselineSeq: number | null;
  unknownSeq: number | null;
  retry: Promise<void> | null;
}
const cleanupIncarnations = new WeakMap<AgentHandle, string>();
const unknownCleanup = new WeakMap<LedgerApi, Map<string, CleanupOwner>>();
/** The in-process cleanup custody fencing a job. Each retained handle is
 * asked again at read time (#637): one that has since proven cessation (a
 * claude-code session proves it only after its child and bridge close,
 * after the disposal that retained it) records its `ceased` receipt and stops
 * fencing here, instead of waiting for a retry or a restart. A handle whose
 * cessation is still unknown, or whose receipt cannot be written, keeps the
 * fence. */
function cleanupOwnershipBlockers(ledger: LedgerApi, jobId: string): readonly string[] {
  const owners = [...(unknownCleanup.get(ledger)?.values() ?? [])].filter((owner) => owner.identity.jobId === jobId);
  for (const owner of owners) {
    let ceased = false;
    try { ceased = owner.handle.cessationEvidence?.() === 'ceased'; } catch { /* unknown keeps the fence */ }
    if (!ceased || owner.retry !== null) continue;
    try { recordCleanup({ ledger }, owner.identity, owner.handle, owner.producerStartSeq); } catch { /* the receipt is retried; the fence stands */ }
  }
  return [...(unknownCleanup.get(ledger)?.values() ?? [])].filter((owner) => owner.identity.jobId === jobId)
    .map(({ identity, handle }) => `retained producer cleanup: minion ${handle.id}, request ${identity.requestId}`);
}

/** One fence gating a job (#637 inventory): what it is, since when, why, and
 * what releases it. Read-only: building it changes nothing, except that a
 * stale fence the reader proves expired is released on the way. */
export interface JobFence {
  readonly kind: 'verification-run' | 'directive' | 'rebrief' | 'recovery-hold' | 'admission' | 'producer' | 'queued-turn' |
    'supervised-producer' | 'cleanup-custody' | 'unreadable';
  readonly subject: string;
  readonly since: string | null;
  readonly ageMs: number | null;
  readonly detail: string;
  readonly release: string;
}

/** Every fence currently gating `jobId`, oldest-first within each kind: the
 * job's unsettled verification runs, live directive requests (with their
 * tagged producer fences), unresolved re-brief markers, open recovery holds,
 * in-process admissions, supervised producers and retained cleanup custody.
 * The same readers the refusals use, so a stuck lane is diagnosable from one
 * answer. */
export function jobFenceInventory(deps: {
  readonly ledger: LedgerApi;
  readonly pendingProducerBlockers: (jobId: string) => readonly string[];
  readonly workerGate?: Pick<PacingGate, 'view'>;
}, jobId: string, now: number = Date.now()): readonly JobFence[] {
  const { ledger } = deps;
  const ageOf = (since: string | null): number | null => {
    if (since === null) return null;
    const ms = Date.parse(since);
    return Number.isFinite(ms) ? Math.max(0, now - ms) : null;
  };
  const fences: JobFence[] = [];
  const push = (fields: Omit<JobFence, 'ageMs'>): void => { fences.push({ ...fields, ageMs: ageOf(fields.since) }); };
  // One unreadable source degrades to a named entry; the others still answer.
  const read = (source: string, collect: () => void): void => {
    try { collect(); } catch (error) {
      push({ kind: 'unreadable', subject: source, since: null, detail: `the ${source} could not be read (${String(error)})`,
        release: 'not known: read the named source directly' });
    }
  };
  read('verification runs', () => {
    for (const run of ledger.listUnsettledVerificationRuns(jobId)) {
      const queued = run.startedAt === null;
      push({ kind: 'verification-run', subject: run.runId ?? '(a run recorded without an id)', since: run.startedAt ?? run.requestedAt,
        detail: `${queued ? 'queued' : 'running'} scope ${run.scope ?? 'unknown'} at ${run.head === null ? 'no recorded head' : run.head.slice(0, 12)}` +
          (run.requestedAt === null ? '' : `, requested ${run.requestedAt}`),
        release: queued
          ? 'settles when it runs, when it is cancelled before it spawns, or when the lane moves past the head it was queued for'
          : 'settles when the run completes or times out, or when a cancel proves its process group gone' });
    }
  });
  read('directive requests', () => {
    const lane = ledger.listWorktrees({ jobId }).find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    for (const row of ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES })) {
      let blockers: readonly { readonly text: string; readonly custody: 'unknown' | 'live' }[];
      try { blockers = ledger.directiveOwnershipBlockers(row.requestId, lane?.id ?? ''); } catch (error) {
        blockers = [{ text: `its producer fences could not be read (${String(error)})`, custody: 'unknown' }];
      }
      push({ kind: 'directive', subject: row.requestId, since: row.createdAt,
        detail: `${row.state}${row.failReason === null ? '' : ` (${row.failReason})`}; producer fences: ` +
          (blockers.length === 0 ? 'none' : blockers.map(({ text, custody }) => `[${custody}] ${text}`).join('; ')),
        release: 'settles when its native turn completes; an interrupted request needs POST /api/silas/directives/<id>/recover, ' +
          'which is refused while a live fence above is named' });
    }
  });
  read('re-brief markers', () => {
    for (const marker of ledger.listPendingRebriefs({ jobId })) {
      push({ kind: 'rebrief', subject: `${marker.id} (${marker.kind})`, since: marker.requestedAt,
        detail: marker.agentId === null ? 'unresolved re-brief request, no worker bound' : `unresolved re-brief request bound to ${marker.agentId}`,
        release: 'settles with its re-brief delivery, or its recovery decision' });
    }
  });
  read('recovery holds', () => {
    for (const hold of ledger.listDirectiveRecoveryHolds({ jobId, openOnly: true })) {
      push({ kind: 'recovery-hold', subject: hold.requestId, since: hold.retiredAt, detail: `${hold.kind} by ${hold.retiredBy}: ${hold.reason}`,
        release: 'released by a fresh accepted directive or re-brief for the job' });
    }
  });
  read('in-process admissions', () => {
    for (const admission of ledger.listJobAdmissions(jobId)) {
      push({ kind: 'admission', subject: admission, since: null, detail: 'an in-process producer is between its reservation and its registration',
        release: 'released when that producer settles' });
    }
  });
  read('live producers', () => {
    for (const text of ledger.liveProducerBlockers(jobId)) {
      // Admissions and verification runs are listed by their own kinds above.
      if (text.startsWith('in-flight admission(s):') || text.startsWith('unsettled verification run(s)')) continue;
      push({ kind: 'producer', subject: text, since: null, detail: text,
        release: 'released when that worker turn, child worker or review round settles' });
    }
  });
  read('pacing queue', () => {
    if (deps.workerGate === undefined) return;
    const agents = new Set(ledger.listAgents().filter((agent) => agent.jobId === jobId).map((agent) => agent.id));
    for (const entry of deps.workerGate.view().worker.queued.filter((queued) => queued.id === jobId || agents.has(queued.id))) {
      push({ kind: 'queued-turn', subject: entry.id, since: entry.queuedAt, detail: `a worker turn waits for a pacing slot: ${entry.label}`,
        release: 'released when the turn gets its slot and runs, or is withdrawn' });
    }
  });
  read('supervised producers', () => {
    for (const text of deps.pendingProducerBlockers(jobId)) {
      push({ kind: 'supervised-producer', subject: text, since: null, detail: text,
        release: 'released when the minion\'s turn, retry or restart settles; open-turn state left on a quiet idle or disposed handle is released when read' });
    }
  });
  read('cleanup custody', () => {
    for (const text of cleanupOwnershipBlockers(ledger, jobId)) {
      push({ kind: 'cleanup-custody', subject: text, since: null, detail: text,
        release: 'released once the retained handle proves cessation and its receipt is written' });
    }
  });
  return fences;
}

function recordCleanup(deps: Pick<DirectiveProgressDeps, 'ledger'>, identity: DirectiveTurnIdentity, handle: AgentHandle, producerStartSeq?: number): void {
  let incarnation = cleanupIncarnations.get(handle);
  if (incarnation === undefined) { incarnation = randomUUID(); cleanupIncarnations.set(handle, incarnation); }
  const key = `${identity.requestId}:${producerStartSeq ?? incarnation}`;
  let owned = unknownCleanup.get(deps.ledger);
  if (owned === undefined) { owned = new Map(); unknownCleanup.set(deps.ledger, owned); }
  let ceased = false;
  try { ceased = handle.cessationEvidence?.() === 'ceased'; } catch { /* UNKNOWN remains a durable fence. */ }
  let owner = owned.get(key);
  if (owner === undefined) {
    if (ceased && producerStartSeq === undefined) return;
    owner = { identity, handle, producerStartSeq, unknownRequired: !ceased, baselineSeq: null, unknownSeq: null, retry: null };
    // Keep the real retry handle BEFORE storage/publication can fail.
    owned.set(key, owner);
  }
  const receipt = (kind: string, afterSeq: number): number | null => {
    const event = deps.ledger.latestJobEventByRequestId(identity.jobId, kind, identity.requestId);
    const payload = event?.payload as { agent_id?: unknown; producer_start_seq?: unknown } | undefined;
    return event !== null && payload?.agent_id === handle.id &&
      (owner.producerStartSeq === undefined ? event.seq > afterSeq : payload.producer_start_seq === owner.producerStartSeq) ? event.seq : null;
  };
  const publish = (kind: string, afterSeq: number): number => receipt(kind, afterSeq) ??
    deps.ledger.appendCustomEvent({ kind, jobId: identity.jobId,
      payload: { request_id: identity.requestId, agent_id: handle.id,
        ...(owner.unknownSeq === null ? {} : { producer_unknown_seq: owner.unknownSeq }),
        ...(owner.producerStartSeq === undefined ? { session_file: handle.sessionFile } : { producer_start_seq: owner.producerStartSeq, producer_identity: identity, session_file: handle.sessionFile, native_producer: (deps.ledger.getEvent(owner.producerStartSeq)!.payload as { native_producer?: unknown }).native_producer }) } }).seq;
  // An append may commit, then throw in publication. On the next pass,
  // reconcile that exact new receipt rather than append duplicate history.
  owner.baselineSeq ??= deps.ledger.latestEventSeq();
  if (owner.unknownRequired) owner.unknownSeq ??= publish('silas.directive-producer-unknown', owner.baselineSeq);
  if (!ceased) return;
  publish('silas.directive-producer-ceased', owner.unknownSeq ?? owner.baselineSeq);
  owned.delete(key); // only after genuine cessation AND committed publication
}

/** Retry only the retained exact physical handle. Coalesce across services;
 * disposal fulfillment still grants no cessation or work permission. */
function retryCleanup(deps: DirectiveProgressDeps, owner: CleanupOwner): Promise<void> {
  if (owner.retry !== null) return owner.retry;
  owner.retry = Promise.resolve().then(async () => {
    const failures: unknown[] = [];
    try { await deps.registry.disposeHandle(owner.handle); } catch (error) { failures.push(error); }
    try { recordCleanup(deps, owner.identity, owner.handle, owner.producerStartSeq); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `retained native cleanup retry failed: ${failures.map(String).join('; ')}`);
  }).finally(() => { owner.retry = null; });
  return owner.retry;
}

/** `exemptOwnRuns` is for the checks that run inside the admitted turn (the
 * runtimes' tool fence): the request's post-admission verification runs (see
 * `LedgerApi.directiveProgressBlockers`) do not fence its further tools
 * (#542). It exempts nothing before the request has its native admission, and
 * no other caller sets it. */
function checkAdmissionFences(deps: DirectiveProgressDeps, identity: DirectiveTurnIdentity, handle?: AgentHandle, producerStartSeq?: number, producer?: DirectiveProducer, historicalReceipt = false, exemptOwnRuns = false,
  awaitedChildren?: readonly string[]): void {
  if (!historicalReceipt) check(deps, identity, true);
  const lane = deps.worktrees.listWorktrees({ jobId: identity.jobId }).find((lane) => lane.kind === 'job' && lane.status !== 'swept');
  const target = deps.ledger.getDirective(identity.requestId)?.nativeTarget;
  const ownSpawningAgentId = handle?.health().state === 'idle' && (target == null || (target.agentId === handle.id && target.sessionFile === handle.sessionFile)) ? handle.id : undefined;
  const ownNativeProducer = handle?.id === producer?.agentId && handle?.sessionFile === producer?.sessionFile ? producer : undefined;
  const durable = deps.ledger.directiveProgressBlockers(identity.requestId, lane?.id ?? '', ownSpawningAgentId, producerStartSeq, ownNativeProducer, exemptOwnRuns, awaitedChildren !== undefined)
    .filter((blocker) => !blocker.startsWith('in-flight admission(s):'));
  const own = new Set([`directive ${identity.requestId}`, `directive recovery ${identity.requestId}`, `rebrief ${identity.requestId}`, ...(deps.ownAdmissionKinds ?? [])]);
  const reservations = deps.ledger.listJobAdmissions(identity.jobId).filter((kind) => !own.has(kind));
  // The turn's own children (its tool-time checks) and the children a turn
  // that ends waits for are exempt; the ledger applies the same rule.
  const exempt = new Set([...(awaitedChildren ?? []), ...(exemptOwnRuns ? deps.ledger.directiveOwnChildren(identity.requestId) : [])]);
  const supervised = [...deps.pendingProducerBlockers(identity.jobId, handle !== undefined && ownNativeProducer !== undefined ? { handle, producer: ownNativeProducer } : undefined,
    exempt.size > 0 ? exempt : undefined), ...cleanupOwnershipBlockers(deps.ledger, identity.jobId)];
  if (durable.length + reservations.length + supervised.length > 0) throw new DirectiveCheckpointError(`directive producer fences: ${[...durable, ...reservations, ...supervised].join('; ')}`);
}

/** Shared HTTP/fresh-successor path. The adapter, not prompt fulfillment,
 * binds actual admission. The same native readback settles boot recovery. */
export async function executeAcceptedDirective(deps: DirectiveProgressDeps, requestId: string): Promise<void> {
  const identity = deps.ledger.directiveTurnIdentity(requestId);
  const row = deps.ledger.getDirective(requestId)!;
  check(deps, identity);
  const release = deps.ledger.beginJobAdmission(row.jobId, `directive ${requestId}`);
  let preparedHandle: AgentHandle | undefined;
  let preparedCleanupAttempted = false;
  let admitted = false;
  let producerStartSeq: number | undefined;
  let dispatchStartSeq: number | undefined;
  let preparedProducer: DirectiveProducer | undefined;
  let originalLane: Pick<WorktreeLane, 'id' | 'path' | 'branch'> | undefined;
  const acceptedPayload = JSON.parse(row.payload) as { blocker_fingerprint?: unknown; gitlab_conflict?: unknown };
  const acceptedConflict = readGitLabConflictBinding(acceptedPayload.gitlab_conflict);
  const checkConflictBeforePrompt = (): void => {
    if (admitted || row.sourceContext?.ruleId !== 'pr-conflict-rebase') return;
    if (acceptedPayload.gitlab_conflict !== undefined && acceptedConflict === null) {
      throw new DirectivePromptRefusedError('the accepted GitLab conflict identity is malformed');
    }
    // Only contrary proof refuses here: a failed newest GitLab read, or one
    // that proves neither a conflict nor a clean merge, is not one, so it
    // never fails the request or spends an attempt.
    const result = gitLabConflictIntent({ ledger: deps.ledger, worktrees: deps.worktrees, jobId: row.jobId,
      fingerprint: typeof acceptedPayload.blocker_fingerprint === 'string' ? acceptedPayload.blocker_fingerprint : undefined,
      conflictPrUrl: acceptedConflict?.prUrl, accepted: { requestId, binding: acceptedConflict } });
    if (result.refusal !== null) throw new DirectivePromptRefusedError(result.refusal.message);
  };
  const checkFreshAdmission = (handle?: AgentHandle): void => {
    checkConflictBeforePrompt();
    const lanes = deps.worktrees.listWorktrees({ jobId: identity.jobId }).filter((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    if (originalLane === undefined || originalLane.branch === null || lanes.length !== 1 || lanes[0]?.id !== originalLane.id ||
        lanes[0].path !== originalLane.path || lanes[0].branch !== originalLane.branch) {
      throw new DirectiveCheckpointError('original registered branch/lane is unavailable or changed; fresh native directive effects are forbidden');
    }
    let branch: string;
    try { branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: originalLane.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).trim(); }
    catch (error) { throw new DirectiveCheckpointError(`original registered branch cannot be proven; fresh native directive effects are forbidden: ${String(error)}`); }
    if (branch !== originalLane.branch) throw new DirectiveCheckpointError('original registered branch differs from the checkout; fresh native directive effects are forbidden');
    const prepared = preparedHandle ?? handle;
    if (prepared !== undefined) assertNativeDirectiveRuntime(prepared);
    if (prepared !== undefined && readDirectiveSessionHeader(prepared.sessionFile).cwd !== originalLane.path) {
      throw new DirectiveCheckpointError('original native cwd differs from its registered lane; fresh directive effects are forbidden');
    }
    // The runtime calls this before every side effect and, once the turn is
    // admitted, before every tool request. Until the request has its native
    // admission the exemption has nothing to pass, so admission is never eased.
    checkAdmissionFences(deps, identity, prepared, producerStartSeq, preparedProducer, false, true);
  };
  try {
    if (!deps.ledger.claimDirectiveDispatch(requestId)) return;
    const lanes = deps.worktrees.listWorktrees({ jobId: identity.jobId }).filter((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    if (lanes.length === 1) { const { id, path, branch } = lanes[0]!; originalLane = { id, path, branch }; }
    dispatchStartSeq = deps.ledger.latestJobEventByRequestId(row.jobId, 'silas.directive-dispatch-started', requestId)!.seq;
    // #680 M1: a lane under an open provider policy stop is refused before
    // any effect, the review clearance below included.
    assertNoProviderPolicyStop(deps.ledger, row.jobId, row.requestKind === 'rebrief' ? 're-brief' : 'directive');
    // A re-brief's fresh reviewer input is resolved before the lane is
    // cleared for it: a refusal leaves the lane's reviews as they are.
    if (row.requestKind === 'rebrief' && originalLane !== undefined) freshReviewInput(deps.ledger, row.jobId, originalLane.path);
    if (row.requestKind === 'rebrief' && deps.clearLaneForWriter !== undefined) {
      check(deps, identity);
      try { await deps.clearLaneForWriter({ jobId: row.jobId, writer: `rebrief ${requestId}` }); }
      catch (error) { throw new DirectiveDispatchDeferredError(error); }
      check(deps, identity); // review clearance is not native admission or permission
    }
    const payload = JSON.parse(row.payload) as { directive: string };
    const directive = row.requestKind === 'rebrief' ? renderRebriefPrompt({ jobId: row.jobId, note: payload.directive, briefing: row.contractSnapshot, workRevision: identity.workRevision,
      reviewRole: isAdmittedBlind(deps.ledger, row.jobId) ? 'blind' : null, deliverable: deps.ledger.getJob(row.jobId)?.deliverable ?? null }) : payload.directive;
    const result = await routeFixDirectiveToMinion({ ...deps, jobId: row.jobId, directive, freshSession: row.requestKind === 'rebrief',
      contract: row.contractSnapshot, owner: `silas-directive:${requestId}`,
      ...(row.contractSnapshot === null || row.requestKind === 'rebrief' ? {} : { continuation: {
        block: `Approved contract revision ${identity.workRevision} at request acceptance:\n${row.contractSnapshot}`,
        freshNote: `Service-bound contract revision ${identity.workRevision}.`,
      } }),
      beforeWriterSideEffect: () => { deps.beforeWriterSideEffect?.(); checkConflictBeforePrompt(); },
      beforeTurnSideEffect: checkFreshAdmission,
      onCleanup: (handle) => {
        if (handle === preparedHandle) preparedCleanupAttempted = true;
        if (handle === preparedHandle && producerStartSeq === undefined) {
          const committed = deps.ledger.latestJobEventByRequestId(identity.jobId, 'silas.directive-producer-started', identity.requestId);
          const native = (committed?.payload as { native_producer?: { incarnation?: string } } | undefined)?.native_producer;
          if (native?.incarnation !== undefined && native.incarnation === preparedProducer?.incarnation) producerStartSeq = committed!.seq;
        }
        recordCleanup(deps, identity, handle, handle === preparedHandle ? producerStartSeq : undefined);
      },
      onPrepared: (handle) => {
        preparedHandle = handle;
        check(deps, identity);
        assertNativeDirectiveRuntime(handle);
        // Issue #453: the runtime's idle/independence attestation and the
        // physical producer journal come BEFORE any retained target. A
        // refusal here (busy session, independent controller, compaction)
        // or a crash in this window leaves no target to fence, so the
        // request stays retirable; the target can never exist without a
        // physical producer record that a later reader can inspect.
        preparedProducer = handle.prepareDirectiveProducer(identity);
        deps.ledger.prepareDirectiveTarget(requestId, { agentId: handle.id, sessionFile: handle.sessionFile });
        producerStartSeq = deps.ledger.startDirectiveProducer(identity, preparedProducer);
      },
      directiveTurn: { identity, beforeAdmission: () => checkFreshAdmission(),
        onAdmitted: (binding) => { admitted = true; deps.ledger.bindDirectiveNativeAdmission(binding); } },
    });
    // Resident routing does not dispose; the same prepared native owner
    // must prove cleanup too. Fresh routing has already disposed/journaled.
    if (preparedHandle !== undefined) {
      if (!preparedCleanupAttempted) {
        preparedCleanupAttempted = true;
        const failures: unknown[] = [];
        try { await deps.registry.disposeHandle(preparedHandle); } catch (error) { failures.push(error); }
        try { recordCleanup(deps, identity, preparedHandle, producerStartSeq); } catch (error) { failures.push(error); }
        if (failures.length > 0) throw new AggregateError(failures, `directive cleanup failed: ${failures.map(String).join('; ')}`);
      }
      if (preparedHandle.cessationEvidence?.() !== 'ceased') throw new DirectiveCheckpointError(`cleanup retains explicit producer ownership for minion ${preparedHandle.id}`);
    }
    check(deps, identity, true);
    if (!result.delivered) {
      if (result.admission === 'none') deps.ledger.failDirective({ requestId, reason: result.note ?? 'proven no effect before native admission' });
      else throw new DirectiveCheckpointError(result.note ?? 'directive admission remains unknown');
      return;
    }
    if (result.outcome === 'error') {
      deps.ledger.appendCustomEvent({ kind: 'job.minion-error', jobId: row.jobId, payload: { agentId: result.minionId, error: result.error ?? 'in-band runtime error', request_id: requestId } });
      throw new DirectiveCheckpointError(`in-band runtime error: ${result.error ?? 'directive native turn failed'}`);
    }
    settleNativeDirective(deps, identity);
  } catch (error) {
    const failures: unknown[] = [error];
    if (error instanceof DirectiveDispatchDeferredError && dispatchStartSeq !== undefined) {
      try { deps.ledger.recordDirectiveDispatchDeferral(identity, dispatchStartSeq, String(error)); }
      catch (journalError) { failures.push(journalError); }
    }
    if (preparedHandle !== undefined && !preparedCleanupAttempted) {
      preparedCleanupAttempted = true;
      try { await deps.registry.disposeHandle(preparedHandle); } catch (cleanupError) { failures.push(cleanupError); }
      try { recordCleanup(deps, identity, preparedHandle, producerStartSeq); } catch (journalError) { failures.push(journalError); }
    }
    const failure = failures.length === 1 ? error : new AggregateError(failures, `directive execution/cleanup failed: ${failures.map(String).join('; ')}`);
    const unproven = promptRefusalUnproven({ error, failures: failures.length, admitted, prepared: preparedHandle });
    const promptRefused = error instanceof DirectivePromptRefusedError && unproven === null;
    const policyStopped = error instanceof ProviderPolicyStoppedError && preparedHandle === undefined;
    if ((error instanceof DirectiveRuntimeUnsupportedError || promptRefused || policyStopped) && failures.length === 1 && !deps.signal.aborted) {
      // Refused before any prompt, every cleanup settled and no prepared
      // producer outlives it: a positive no-effect. A runtime refusal cannot
      // change on retry; an admission refusal is the caller's fresh decision;
      // a policy-stopped lane stays refused until the job is binned.
      deps.ledger.failDirective({ requestId, reason: promptRefused ? `refused before any prompt: ${error.message}` : error.message });
    } else if (!deps.signal.aborted) {
      // An admission refusal that cannot be proven a no-effect says why.
      const note = error instanceof DirectivePromptRefusedError ? `${String(failure)} — kept for reconciliation: ${unproven ?? 'unknown'}` : String(failure);
      deps.ledger.recordDirectiveReconcile({ requestId, note });
      surfaceDirectiveRecovery(deps, requestId, note);
    }
  } finally { release(); }
}

/** Account only for exact physical ownership. A safe transcript never alone
 * proves producer cessation, and original host death alone never proves tool
 * death: only a dead turn's own evidence bounding its effects does (see
 * classifyDeadDirectiveTurn). */
function reconcileNativeProducer(deps: DirectiveProgressDeps, identity: DirectiveTurnIdentity): void {
  const row = deps.ledger.getDirective(identity.requestId)!;
  if (row.nativeTarget === null) return;
  const owners = inspectDirectiveProducers(row.nativeTarget.sessionFile, identity);
  const sessionOwners = inspectDirectiveProducers(row.nativeTarget.sessionFile);
  // A proven-dead host may have left a torn final line; it is no evidence either way.
  const proof = inspectDirectiveCheckpoint(row.nativeTarget.sessionFile, identity, { tolerateTornTail: owners.some(({ evidence }) => evidence === 'host-absent') });
  if (owners.length === 0 || sessionOwners.some(({ evidence }) => evidence === 'unknown')) throw new DirectiveCheckpointError(`exact original physical native producer cessation unproven; start ${deps.ledger.latestJobEventByRequestId(identity.jobId, 'silas.directive-producer-started', identity.requestId)?.seq ?? 'unbound'}`);
  // Host absence proves the producer gone, not what it did. The turn's own durable
  // evidence bounds its effects (`none`, `bounded`), and then the cessation is
  // accounted for like a completed turn's; otherwise the refusal stands — after the
  // exact stale turn row is repaired (below).
  let deadRefusal: DirectiveCheckpointError | null = null;
  if (owners.some(({ evidence }) => evidence === 'host-absent') &&
      (proof.state === 'unknown' || proof.state === 'resumable' || (proof.state === 'terminal' && !proof.ok))) {
    const dead = classifyDeadDirectiveTurn(row.nativeTarget.sessionFile, identity);
    if (dead.verdict === 'unbounded') deadRefusal = new DirectiveCheckpointError(`original host absent but native effects/checkpoint remain incomplete (${describeDeadTurn(dead)})`);
  }
  const start = deps.ledger.latestJobEventByRequestId(identity.jobId, 'silas.directive-producer-started', identity.requestId);
  const producer = (start?.payload as { native_producer?: unknown } | undefined)?.native_producer;
  const owner = start === null ? owners.at(-1) : owners.find(({ producer: native }) => JSON.stringify(native) === JSON.stringify(producer));
  /** The killed service also left the dead turn `streaming`. That row records the
   * dead process, not a live turn (a live turn always holds a handle); repairing
   * it is exact physical cessation, never permission. Before the `unbounded`
   * refusal it is what makes the card's owner exit (/abandon) reachable: the
   * abandonment route refuses any `live` entry, and this row would be one. */
  const repairExactCessationRow = (): void => {
    if (owner === undefined) return;
    const stale = deps.ledger.getAgent(owner.producer.agentId);
    if (JSON.stringify(sessionOwners.at(-1)?.producer) === JSON.stringify(owner.producer) && stale?.jobId === identity.jobId &&
        stale.sessionFile === owner.producer.sessionFile && deps.registry.getHandle(stale.id) === null && stale.state !== 'disposed') {
      deps.ledger.setAgentState(stale.id, 'disposed');
    }
  };
  if (deadRefusal !== null) { repairExactCessationRow(); throw deadRefusal; }
  if (owner === undefined) throw new DirectiveCheckpointError('legacy/unbound physical producer start remains UNKNOWN');
  const lockBlocker = directiveProducerLockBlocker(sessionOwners.at(-1)!.producer);
  if (lockBlocker !== null) throw new DirectiveCheckpointError(lockBlocker);
  repairExactCessationRow();
  if (start === null) return;
  const ceased = deps.ledger.latestJobEventByRequestId(identity.jobId, 'silas.directive-producer-ceased', identity.requestId);
  if ((ceased?.payload as { producer_start_seq?: unknown } | undefined)?.producer_start_seq === start.seq) return;
  // Record this positively proven physical cessation before admission checks:
  // its own durable UNKNOWN cleanup is precisely the debt being reconciled.
  // This is no work permission; callers retain all independent fences before
  // publishing delivery, consuming a checkpoint or starting another producer.
  deps.ledger.appendCustomEvent({ kind: 'silas.directive-producer-ceased', jobId: identity.jobId, payload: {
    request_id: identity.requestId, agent_id: owner.producer.agentId, session_file: owner.producer.sessionFile,
    producer_start_seq: start.seq, producer_identity: identity, native_producer: owner.producer, evidence: owner.evidence,
  } });
}

/** Host absence is usable only with the exact successful accountable
 * checkpoint. Both first publication and receipt replay still run the
 * complete independent admission/producer fences after this inspection. */
function assertCompletedNativeOwnership(file: string, identity: DirectiveTurnIdentity, proof: Extract<DirectiveCheckpoint, { state: 'terminal' }>): void {
  const owners = inspectDirectiveProducers(file, identity);
  const sessionOwners = inspectDirectiveProducers(file);
  if (!proof.ok || owners.length === 0 || owners.some(({ producer }) => producer.agentId !== proof.binding.agentId || producer.sessionId !== proof.binding.sessionId) ||
      sessionOwners.length === 0 || sessionOwners.some(({ evidence }) => evidence === 'unknown') || directiveSessionLockBlocker(file) !== null) {
    throw new DirectiveCheckpointError('correlated delivery retains UNKNOWN native physical ownership');
  }
}

/** Completion first, correlated and idempotent: no worker execution. */
export function settleNativeDirective(deps: DirectiveProgressDeps, identity: DirectiveTurnIdentity): boolean {
  let row = deps.ledger.getDirective(identity.requestId);
  if (row === null || isDirectiveTerminal(row.state)) return row?.state === 'settled';
  // Historical admission is an exact prefix fact, not work permission.
  // Restore it even when later bytes/effects or physical ownership are UNKNOWN.
  if (row.nativeTarget !== null) row = deps.ledger.bindDirectiveNativeAdmission(inspectDirectiveAdmission(row.nativeTarget.sessionFile, identity));
  const landed = deps.ledger.latestJobEventByRequestId(row.jobId, 'job.delivered', row.requestId);
  if (landed !== null && row.state === 'admitted') {
    if (deps.ledger.recoveryOwnerBasis('directive', row.requestId).owned) throw new DirectiveCheckpointError('original receipt remains owned by its explicitly transferred owner reservation');
    if (row.nativeTarget === null) throw new DirectiveCheckpointError('correlated delivery lacks its persisted native target');
    reconcileNativeProducer(deps, identity);
    const proof = inspectDirectiveCheckpoint(row.nativeTarget.sessionFile, identity);
    if (proof.state !== 'terminal' || !proof.ok) throw new DirectiveCheckpointError('correlated delivery lacks an exact successful native terminal checkpoint');
    const completion = readDirectiveCompletion(row.nativeTarget.sessionFile, identity, proof.checkpointId);
    assertCompletedNativeOwnership(row.nativeTarget.sessionFile, identity, proof);
    const payload = landed.payload as { request_id?: unknown; agentId?: unknown; sha?: unknown; work_revision?: unknown; candidate_delivery_proven?: unknown; native_completion?: unknown };
    const job = deps.ledger.getJob(identity.jobId);
    const currentAuthority = deps.ledger.directiveCurrentAuthority(identity.jobId);
    const historical = job?.status === 'parked' || currentAuthority.workRevision !== identity.workRevision ||
      currentAuthority.contractSha256 !== identity.contractSha256 || currentAuthority.authorityEpoch !== identity.authorityEpoch;
    if (historical && payload.request_id === identity.requestId && payload.agentId === proof.binding.agentId && payload.work_revision === 0 &&
        payload.candidate_delivery_proven !== true && payload.native_completion == null) {
      checkAdmissionFences(deps, identity, undefined, undefined, undefined, true);
      deps.ledger.recordDirectiveDelivery({ requestId: row.requestId, eventSeq: landed.seq });
      return true;
    }
    const native = typeof payload.native_completion === 'object' && payload.native_completion !== null
      ? payload.native_completion as { identity?: unknown; checkpoint_id?: unknown; binding?: unknown; receipt?: unknown }
      : null;
    if (payload.request_id !== identity.requestId || payload.agentId !== proof.binding.agentId || payload.work_revision !== identity.workRevision ||
        payload.sha !== (completion?.head ?? null) || typeof payload.candidate_delivery_proven !== 'boolean' ||
        payload.candidate_delivery_proven && (completion === null || completion.head === null) ||
        native === null || !isDeepStrictEqual(native.identity, identity) || native.checkpoint_id !== proof.checkpointId ||
        !isDeepStrictEqual(native.binding, proof.binding) || !isDeepStrictEqual(native.receipt, completion)) {
      throw new DirectiveCheckpointError('correlated delivery does not bind the exact native completion receipt and checkpoint');
    }
    checkAdmissionFences(deps, identity, undefined, undefined, undefined, true);
    deps.ledger.recordDirectiveDelivery({ requestId: row.requestId, eventSeq: landed.seq });
    return true;
  }
  if (row.nativeTarget === null) return false;
  reconcileNativeProducer(deps, identity);
  const proof = inspectDirectiveCheckpoint(row.nativeTarget.sessionFile, identity);
  const binding = readDirectiveBinding(row.nativeTarget.sessionFile, identity.requestId);
  if (binding?.userEntryId != null) deps.ledger.bindDirectiveNativeAdmission(binding);
  if (proof.state !== 'terminal' || !proof.ok) return false;
  assertCompletedNativeOwnership(row.nativeTarget.sessionFile, identity, proof);
  const completion = readDirectiveCompletion(row.nativeTarget.sessionFile, identity, proof.checkpointId);
  // Amendments accepted while this process runs the turn do not make its
  // completion history (#632): it is a current delivery of the revision it
  // was accepted at, and a material amendment it did not carry stays pending.
  // A restart's reconcile of an earlier completion stays historical.
  const current = deps.ledger.directiveCurrentAuthority(identity.jobId);
  const authorityChanged = current.workRevision !== identity.workRevision || current.contractSha256 !== identity.contractSha256 ||
    current.authorityEpoch !== identity.authorityEpoch;
  if (deps.ledger.getJob(identity.jobId)?.status === 'parked' || (authorityChanged && !deps.ledger.directiveAuthorityAbsorbed(identity))) {
    if (deps.signal.aborted) throw new DirectiveCheckpointError('service stopping — historical bookkeeping cancelled');
    checkAdmissionFences(deps, identity, undefined, undefined, undefined, true);
    const lane = deps.worktrees.listWorktrees({ jobId: identity.jobId }).find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    deps.ledger.recordHistoricalNativeDirectiveCompletion(identity, lane?.id ?? '');
    return true;
  }
  check(deps, identity, true);
  // #161 later turns: a fix or wake turn that ends while child workers it
  // commissioned are owed is a wait, not the delivery: decided from the
  // ledger alone (the minion's children and its own seen marks), so a
  // restart that reconciles this completion decides the same way.
  const childWait = deps.ledger.directiveTurnChildWait(row.requestId);
  // Past the limit of waits in a row the turn is the delivery: the job's
  // note says why from the moment it is decided (the delivery itself, as
  // any, waits for the lane's producers, the children included, to stop).
  const boundNote = !childWait.wait && childWait.children.length > 0
    ? `minion turn delivers although child workers are owed (${childWait.children.join(', ')}): ${childWait.reason}` : null;
  const noteBound = (): void => { if (boundNote !== null && deps.ledger.getJob(row.jobId)?.note !== boundNote) deps.ledger.noteJob(row.jobId, boundNote); };
  noteBound();
  checkAdmissionFences(deps, identity, undefined, undefined, undefined, false, false, childWait.wait ? childWait.children : undefined);
  // Preserve the exact accepted revision; completion proves no newer input.
  flipJobToWorking(deps.ledger, identity.jobId);
  noteBound();
  check(deps, identity, true);
  const phase = deps.ledger.findPhaseHandoffByRequest({ jobId: row.jobId, requestId: row.requestId });
  if (row.requestKind === 'rebrief' && deps.ledger.latestJobEventByRequestId(row.jobId, 'silas.rebrief', row.requestId) === null) {
    deps.ledger.appendCustomEventIfCurrentDirective({ kind: 'silas.rebrief', jobId: row.jobId, payload: {
      request_id: row.requestId, minion_id: proof.binding.agentId, note: (JSON.parse(row.payload) as { directive: string }).directive,
      ...(phase === null ? {} : { phase_id: phase.phaseId }),
      ...(row.sourceContext?.ruleId === undefined ? {} : { rule_id: row.sourceContext.ruleId }),
      ...(row.sourceContext?.sourceRoundId === undefined ? {} : { source_round_id: row.sourceContext.sourceRoundId }),
      ...(row.sourceContext?.source === undefined ? {} : { source: row.sourceContext.source }),
    } }, identity);
  }
  // The re-brief was given either way; a turn that waits settles here.
  if (childWait.wait) {
    deps.ledger.recordDirectiveWait(row.requestId);
    return true;
  }
  const delivery = recordFollowUpDelivery({ ledger: {
    appendCustomEvent: (fields) => deps.ledger.appendCustomEventIfCurrentDirective({ kind: fields.kind, jobId: identity.jobId, payload: fields.payload }, identity),
    getJob: (id) => deps.ledger.getJob(id), openReportObligation: (fields) => deps.ledger.openReportObligation(fields),
  }, worktrees: deps.worktrees, jobId: row.jobId,
    agentId: proof.binding.agentId, source: row.requestKind === 'rebrief' ? 'silas-rebrief' : 'silas-directive', requestId: row.requestId,
    ...(phase === null ? {} : { phaseId: phase.phaseId }), workRevision: identity.workRevision,
    nativeCompletion: { sha: completion?.head ?? null, provenance: { identity, checkpoint_id: proof.checkpointId, binding: proof.binding,
      receipt: completion, physical_cessation: inspectDirectiveProducers(row.nativeTarget.sessionFile, identity) } } });
  deps.ledger.recordDirectiveDelivery({ requestId: row.requestId, eventSeq: delivery.eventSeq });
  if (delivery.sha === null) deps.ledger.recordBlockedObservation(row.jobId, { logicalStep: 'operation',
    incidentKey: `directive-completion-head:${row.requestId}`, category: { kind: 'known', category: 'restart-recovery' }, observedAtSeq: delivery.eventSeq,
    nextAction: { kind: 'gru-decision', decision: `Original request ${row.requestId} genuinely completed accepted revision ${identity.workRevision}, but its completion HEAD is unproven. Preserve that progress; inspect current original-lane artifacts and use separately accepted current authority/current-head verification and review. Never invent the old HEAD or replay the request.` } });
  return true;
}

export function surfaceDirectiveRecovery(deps: Pick<DirectiveProgressDeps, 'ledger' | 'notifications'> & { readonly worktrees?: Pick<WorktreePort, 'listWorktrees'> }, requestId: string, reason: string): void {
  const row = deps.ledger.getDirective(requestId);
  const job = row === null ? null : deps.ledger.getJob(row.jobId);
  if (row === null || isDirectiveTerminal(row.state) || job === null || isJobTerminal(job.status)) return;
  // A closeout that owes this request its end resolves the card itself (#523).
  if (deps.ledger.hasPendingCloseout(requestId)) return;
  if (deps.ledger.recoveryOwnerBasis('directive', requestId).owned) {
    surfaceRecoveryOwnerTransfer(deps, 'directive', requestId);
    return;
  }
  const debt = deps.ledger.openDirectiveRecoveryDebt(requestId, reason);
  const current = deps.ledger.directiveCurrentAuthority(row.jobId);
  const custody = deps.ledger.directiveCustodyGaps(row);
  // #523: the card's identity is (request, debt generation). Gru resolving it for
  // this generation, with nothing about it changed since, is an answer — a later
  // pass does not raise it again. A card of another generation, or one written
  // before the identity line existed, is not that answer.
  const kind = `${DIRECTIVE_RECOVERY_CARD_PREFIX}${requestId}`;
  const identityLine = directiveRecoveryIdentityLine(requestId, debt.generation);
  if (deps.ledger.findNotificationByKind(kind, 'active') === null) {
    const newest = deps.ledger.latestNotificationByKind(kind);
    if (newest !== null && directiveRecoveryCardIdentity(newest) === identityLine) return;
  }
  // The card's own instruction must match what /recover will do: custody that is
  // still unknown needs the owner, and a live fence refuses until it clears. The
  // tags come from the same ownership read the route uses (never a reason string).
  let fences: readonly { readonly text: string; readonly custody: 'unknown' | 'live' }[];
  try {
    const lane = deps.worktrees?.listWorktrees({ jobId: row.jobId }).find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    fences = deps.ledger.directiveOwnershipBlockers(requestId, lane?.id ?? '');
  } catch { fences = [{ text: 'the producer fences could not be read', custody: 'unknown' }]; }
  const unknownCustody = custody.length > 0 || fences.some(({ custody: tagged }) => tagged === 'unknown');
  const dead = deadTurnLine(deps.ledger, requestId, !unknownCustody);
  postRecoveryIncident(deps.notifications, { kind, routing: 'action-required', severity: 'error',
    title: `Directive ${requestId}: concrete Gru recovery decision owed (job ${row.jobId})`,
    detail: `${identityLine}\nRequest ${requestId}; payload_hash ${row.payloadHash}; generation ${debt.generation}; authority_epoch ${deps.ledger.directiveRecoveryEpoch(row.jobId)}; ` +
      `current approved work_revision ${current.workRevision}, contract_sha256 ${current.contractSha256}; native target ${JSON.stringify(row.nativeTarget)}; blocker/evidence: ${reason}.${dead.line} Inspect GET /api/silas/directives/${requestId}, ` +
      (custody.length > 0 || unknownCustody || dead.unbounded
        ? `but its producer custody is unknown (${[
          ...custody,
          ...(dead.unbounded ? [DEAD_TURN_UNBOUNDED] : []),
          ...fences.filter(({ custody: tagged }) => tagged === 'unknown').map(({ text }) => text),
        ].join('; ') || 'no dead-turn verdict exists'}): a successor or retirement is refused. It needs the owner: ${ownerAbandonmentAsk()}`
        : `then POST /api/silas/directives/${requestId}/recover with a fresh named successor (rebrief-successor when the work needs a fresh session) or a real reserved owner obligation; ` +
          'if a live fence is still named above (a worker turn, session lock or lane process on the job), wait for it to clear first — the successor or retirement is refused until then, and no owner decision is needed for it; ' +
          'if it was already retired and a later request carrying its work was actually admitted, settle with reconcile-admitted naming that request. ' +
          'No prompt replay. Retirement alone, generic Ops holds and prose disposition do not settle this debt.'),
    ...(row.admissionMinion === null ? {} : { agentId: row.admissionMinion }), dedupe: 'active' });
}

/** The one dead-turn verdict that still needs a human: the evidence was read
 * and did not bound the turn. A request whose verdict is absent (an `unknown`
 * producer, a foreign host, an unobserved independent controller, a torn
 * journal) has NO verdict at all — the card must say that, never hand the owner
 * the unbounded judgement the service never made. */
export const DEAD_TURN_UNBOUNDED = 'the dead turn is unbounded';

/** What the service read from a dead turn's own evidence (restart custody),
 * for the recovery card; empty when the request's producer is not host-absent.
 * `none` and `bounded` need no owner. `unbounded` is the one residue a human
 * can still judge; the card keeps today's owner-abandonment ask and names the
 * verdict, never a "continue?" question (the authorisation path for that answer
 * is a separate change). */
function deadTurnLine(ledger: Pick<LedgerApi, 'deadTurnEvidence'>, requestId: string, allowNoOwner: boolean): { readonly line: string; readonly unbounded: boolean } {
  try {
    const found = ledger.deadTurnEvidence(requestId);
    if (found === null) return { line: '', unbounded: false };
    const { dead } = found;
    // A live fence or a custody gap keeps the request with its own fence; the card says so below.
    if (dead.verdict !== 'unbounded') return { unbounded: false, line: ` Dead turn (its host is gone), read from its own evidence — ${describeDeadTurn(dead)}.${allowNoOwner ? ' This needs no owner: the dead turn is settled and only a live fence named above can still refuse a successor.' : ''}` };
    // The owner's ask closes the card (a successor is refused while the verdict is unbounded).
    return { unbounded: true, line: ` Dead turn (its host is gone), read from its own evidence — ${describeDeadTurn(dead)}.` };
  } catch (error) {
    // Unreadable evidence is unbounded, as it is at every other custody surface:
    // the card must ask the owner, never point at a successor call the preflight refuses.
    return { unbounded: true, line: ` The dead turn's evidence could not be read (${shownText(String(error), 200)}).` };
  }
}

/** The card text that hands an unknown-custody request to the owner: Gru
 * asks, it never abandons. */
function ownerAbandonmentAsk(): string {
  return 'ask the owner whether to abandon it by proposing it with POST /api/owner-approvals, so the owner\'s Approve carries it out. ' +
    'Never call /abandon yourself.';
}

/** A live request on a terminal job never runs again: the job merged, or
 * went terminal before live directives refused a terminal status write
 * (a legacy bin or done). Completion still settles from exact native
 * evidence (bookkeeping only); otherwise the request stays visible on an
 * unbound card, never hidden behind the terminal status. */
export function observeTerminalJobDirective(deps: DirectiveProgressDeps, requestId: string): void {
  const row = deps.ledger.getDirective(requestId);
  const job = row === null ? null : deps.ledger.getJob(row.jobId);
  if (row === null || isDirectiveTerminal(row.state) || job === null || !isJobTerminal(job.status)) return;
  let evidence = 'no exact native completion evidence';
  if (row.nativeTarget !== null) {
    try {
      if (settleNativeDirective(deps, deps.ledger.directiveTurnIdentity(requestId))) return;
    } catch (error) { evidence = String(error); }
  }
  const current = deps.ledger.getDirective(requestId) ?? row;
  const kind = `silas.directive-unreconciled.${requestId}`;
  // A card bound to the admission minion while the job was live reads as a
  // closed receipt now that the job is terminal: replace it, unbound.
  const prior = deps.ledger.findNotificationByKind(kind, 'active');
  if (prior !== null && prior.agentId !== null && prior.routing === 'action-required') deps.ledger.resolveNotificationById(prior.id, 'directive-terminal-job-card');
  postRecoveryIncident(deps.notifications, { kind, routing: 'action-required', severity: 'error',
    title: `Directive ${requestId} is still ${current.state} on ${job.status} job ${row.jobId}`,
    detail: `Request ${requestId} (payload_hash ${row.payloadHash}) has no terminal receipt, but job ${row.jobId} is ${job.status}: it never runs again ` +
      `and its outcome stays UNKNOWN (${evidence}). Inspect GET /api/silas/directives/${requestId}. Retire it with POST /api/silas/directives/${requestId}/retire ` +
      `when the service can verify cessation; if its producer custody is unknown, ${ownerAbandonmentAsk()} Neither claims completion or no effect.`,
    dedupe: 'active' });
}

/** One service owns all background continuations. Bounded round-robin
 * reconsideration never abandons other lanes behind an ambiguous prefix. */
export class DirectiveProgressService {
  private readonly active = new Map<string, Promise<void>>();
  private disposed = false;
  private readonly stop = new AbortController();
  private readonly deps: DirectiveProgressDeps;
  private readonly bootWatermark: number;
  constructor(deps: DirectiveProgressDeps) {
    this.deps = { ...deps, signal: AbortSignal.any([deps.signal, this.stop.signal]) };
    this.bootWatermark = deps.ledger.latestEventSeq();
  }

  reconsider(limit = 100): void {
    if (this.disposed || this.deps.signal.aborted) return;
    const retained = unknownCleanup.get(this.deps.ledger);
    for (const [key, owner] of retained ?? []) {
      recordCleanup(this.deps, owner.identity, owner.handle, owner.producerStartSeq);
      if (retained?.get(key) !== owner || this.active.has(owner.identity.requestId)) continue;
      const { identity } = owner;
      const release = this.deps.ledger.beginJobAdmission(identity.jobId, `directive cleanup ${identity.requestId}`);
      const run = retryCleanup(this.deps, owner).catch((error: unknown) => {
        if (!this.deps.signal.aborted) surfaceDirectiveRecovery(this.deps, identity.requestId, String(error));
      }).finally(() => { release(); this.active.delete(identity.requestId); });
      this.active.set(identity.requestId, run);
    }
    const scope = 'directive-native-progress';
    let cursor = this.deps.ledger.readReconcileCursor(scope) ?? 0;
    const rows = this.deps.ledger.listPendingDirectives({ states: LIVE_DIRECTIVE_STATES, rowidCursor: cursor, limit });
    for (const row of rows) {
      cursor = this.deps.ledger.directiveRowid(row.requestId) ?? cursor;
      if (this.active.has(row.requestId) || this.deps.ledger.listJobAdmissions(row.jobId).length > 0) continue;
      // The job's binning is closing this request out (#523): it is never
      // redispatched, and no recovery card is posted for what the closeout ends.
      if (this.deps.ledger.hasPendingCloseout(row.requestId)) continue;
      const job = this.deps.ledger.getJob(row.jobId);
      if (job === null) continue;
      if (isJobTerminal(job.status)) {
        observeTerminalJobDirective(this.deps, row.requestId);
        continue;
      }
      // Publication may run inside synchronous intake before its HTTP owner
      // reserves. Observe only after that turn, rechecking ownership; this
      // never provides no-effect proof or permission to dispatch a null target.
      if (row.baselineSeq >= this.bootWatermark && row.dispatchStartedAt === null && row.failReason === null && !this.deps.ledger.isRecoverySuccessor(row.requestId)) {
        queueMicrotask(() => {
          const current = this.deps.ledger.getDirective(row.requestId);
          if (!this.disposed && !this.deps.signal.aborted && !this.active.has(row.requestId) && current?.state === 'dispatching' &&
              current.dispatchStartedAt === null && this.deps.ledger.listJobAdmissions(row.jobId).length === 0) this.start(row.requestId);
        });
        continue;
      }
      if (this.deps.ledger.recoveryOwnerBasis('directive', row.requestId).owned) {
        surfaceRecoveryOwnerTransfer(this.deps, 'directive', row.requestId);
        continue;
      }
      this.start(row.requestId);
    }
    this.deps.ledger.writeReconcileCursor({ scope, cursor: rows.length < limit ? 0 : cursor });
    // Historical ambiguity must not monopolize native dispatch. Observe its
    // independent bounded page after scheduling unrelated authorized work;
    // storage/publication failures still fail the deterministic pass loudly.
    observePendingRebriefs({ ...this.deps, stopSignal: this.deps.signal }, { limit });
  }

  private start(requestId: string): void {
    const row = this.deps.ledger.getDirective(requestId)!;
    // Reservation precedes the first await, including pace admission/spawn.
    const release = this.deps.ledger.beginJobAdmission(row.jobId, `directive recovery ${requestId}`);
    const run = this.recover(requestId).catch((error: unknown) => {
      if (!this.deps.signal.aborted) surfaceDirectiveRecovery(this.deps, requestId, String(error));
    }).finally(() => { release(); this.active.delete(requestId); });
    this.active.set(requestId, run);
  }

  private async recover(requestId: string): Promise<void> {
    const deps = this.deps;
    const identity = deps.ledger.directiveTurnIdentity(requestId);
    let row = deps.ledger.getDirective(requestId)!;
    // A successor accepted atomically by Gru is fresh authority. A consumed
    // predecessor's uncertain original work is never replayed.
    if (row.nativeTarget === null) {
      if (deps.ledger.hasDirectiveDispatchDeferral(row.requestId) || row.dispatchStartedAt === null && deps.ledger.isRecoverySuccessor(row.requestId)) {
        await executeAcceptedDirective(deps, requestId);
        return;
      }
      throw new DirectiveCheckpointError('accepted request has no exact native association; inspect before choosing fresh authority');
    }
    if (settleNativeDirective(deps, identity)) return;
    check(deps, identity);
    row = deps.ledger.getDirective(requestId)!;
    if (row.recoveryCheckpoint !== null) throw new DirectiveCheckpointError('original checkpoint claim was already consumed; never prepare or replay it');
    const proof = inspectDirectiveCheckpoint(row.nativeTarget!.sessionFile, identity);
    if (proof.state !== 'resumable') throw new DirectiveCheckpointError(proof.state === 'unknown' ? proof.reason : proof.error ?? 'native error/abort is incomplete');
    const lanes = deps.worktrees.listWorktrees({ jobId: row.jobId }).filter((lane) => lane.kind === 'job' && lane.status !== 'swept');
    if (lanes.length !== 1) throw new DirectiveCheckpointError('recovery requires the original single live job lane');
    const lane = lanes[0]!;
    let producerStartSeq: number | undefined;
    let producer: DirectiveProducer | undefined;
    let handle: AgentHandle | null = null;
    const assertOriginalBranch = (): void => {
      const current = deps.worktrees.listWorktrees({ jobId: row.jobId }).filter((item) => item.kind === 'job' && item.status !== 'swept');
      const header = readDirectiveSessionHeader(proof.binding.sessionFile);
      if (current.length !== 1 || current[0]!.id !== lane.id || current[0]!.path !== lane.path ||
          current[0]!.branch !== lane.branch || header.cwd !== lane.path || lane.branch === null) {
        throw new DirectiveCheckpointError('original registered branch/lane/cwd is unavailable or changed; native continuation is forbidden');
      }
      let branch: string;
      try { branch = execFileSync('git', ['-C', lane.path, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }).trim(); }
      catch (error) { throw new DirectiveCheckpointError(`original registered branch cannot be proven; native continuation is forbidden: ${String(error)}`); }
      if (branch !== lane.branch) throw new DirectiveCheckpointError('original registered branch differs from the checkout; native continuation is forbidden');
    };
    const assertProducerFences = (): void => {
      check(deps, identity);
      assertOriginalBranch(); // before/after awaits, checkpoint claim, and every actual SDK tool boundary
      const ownNativeProducer = handle?.id === producer?.agentId && handle?.sessionFile === producer?.sessionFile ? producer : undefined;
      const durable = deps.ledger.directiveProgressBlockers(requestId, lane.id, handle?.health().state === 'idle' ? handle.id : undefined, producerStartSeq, ownNativeProducer)
        .filter((blocker) => !blocker.startsWith('in-flight admission(s):'));
      const own = `directive recovery ${requestId}`;
      const admissions = deps.ledger.listJobAdmissions(row.jobId).filter((kind) => kind !== own);
      const supervised = [...deps.pendingProducerBlockers(row.jobId, handle !== null && ownNativeProducer !== undefined ? { handle, producer: ownNativeProducer } : undefined), ...cleanupOwnershipBlockers(deps.ledger, row.jobId)];
      if (durable.length > 0 || admissions.length > 0 || supervised.length > 0) throw new DirectiveCheckpointError(`producer ownership remains: ${[...durable, ...admissions, ...supervised].join('; ')}`);
    };
    assertProducerFences();
    let lease: PacingLease | null = null;
    let cleanup: Promise<void> | null = null;
    const failures: unknown[] = [];
    const disposeOwned = (): Promise<void> => {
      if (handle === null) return Promise.resolve();
      const target = handle;
      cleanup ??= Promise.resolve().then(async () => {
        try { await deps.registry.disposeHandle(target); } catch (error) { failures.push(error); }
        // Record ownership even when disposal fails; neither Promise
        // fulfillment nor a cleanup error establishes actual cessation.
        try { recordCleanup(deps, identity, target, producerStartSeq); } catch (error) { failures.push(error); }
      });
      return cleanup;
    };
    const abort = (): void => { void disposeOwned(); };
    let completed = false;
    try {
      if (deps.workerGate !== undefined) lease = await deps.workerGate.acquireWorkerTurn({ id: row.jobId, jobId: row.jobId, label: `checkpoint recovery → ${requestId}`, signal: deps.signal });
      assertProducerFences();
      const head = resolveGitCommit(lane.path, 'HEAD');
      // The tool set the session was bound with. A binding with no recorded
      // set had none: the registry wired no session tools before #161's
      // fix, and claude-code bindings record none (it hosts none).
      const recorded = proof.binding.nativeTools ?? [];
      const tools = recorded.length === 0 ? [] : (deps.parentTools?.(proof.binding.agentId) ?? []).filter((tool) => recorded.includes(tool.name));
      const predecessor = inspectDirectiveProducers(proof.binding.sessionFile, identity).at(-1);
      handle = await deps.registry.spawn('minion', { resumeFile: proof.binding.sessionFile, agentId: proof.binding.agentId,
        ...(predecessor === undefined ? {} : { directiveRecoveryProducer: predecessor.producer }),
        cwd: lane.path, signal: deps.signal, ...(tools.length === 0 ? {} : { nativeTools: tools }),
        ...taskProfileSpawnOptions(deps.ledger, row.jobId, row.contractSnapshot) });
      deps.signal.addEventListener('abort', abort, { once: true });
      check(deps, identity);
      assertOriginalBranch(); // refuse before preparing or claiming a new continuation producer
      if (handle.id !== proof.binding.agentId || handle.sessionFile !== proof.binding.sessionFile) throw new DirectiveCheckpointError('runtime changed the original native/logical session');
      if (handle.prepareDirectiveProducer === undefined) throw new DirectiveCheckpointError('runtime cannot attest physical checkpoint ownership');
      producer = handle.prepareDirectiveProducer(identity);
      producerStartSeq = deps.ledger.startDirectiveProducer(identity, producer);
      if (handle.id !== proof.binding.agentId || handle.sessionFile !== proof.binding.sessionFile || handle.resumeDirective === undefined) throw new DirectiveCheckpointError('runtime did not preserve exact native/logical session continuation capability');
      if (resolveGitCommit(lane.path, 'HEAD') !== head) throw new DirectiveCheckpointError('lane changed during checkpoint spawn');
      const continuedSession = handle.sessionFile;
      const continuation = handle.resumeDirective(identity, proof.checkpointId, assertProducerFences, () => {
        assertProducerFences();
        deps.ledger.claimDirectiveCheckpoint(identity, proof.checkpointId);
      });
      // Observe the actual native continuation on success OR refusal, never
      // create a second prompt or infer delivery from the observation.
      const observation = continuation.then(
        () => deps.observeBlindTurn?.(row.jobId, continuedSession),
        () => deps.observeBlindTurn?.(row.jobId, continuedSession),
      ).then(() => undefined, () => undefined);
      const verdict = await continuation;
      await observation;
      assertProducerFences();
      if (!verdict.ok) throw new DirectiveCheckpointError(verdict.error ?? 'native continuation failed');
      completed = true;
    } catch (error) { failures.push(error); } finally {
      try { deps.signal.removeEventListener('abort', abort); } catch (error) { failures.push(error); }
      try { lease?.release(); } catch (error) { failures.push(error); }
      try { await disposeOwned(); } catch (error) { failures.push(error); }
    }
    if (handle !== null) {
      try {
        if (handle.cessationEvidence?.() !== 'ceased') throw new DirectiveCheckpointError(`cleanup retains explicit producer ownership for minion ${handle.id}`);
      } catch (error) { failures.push(error); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `checkpoint continuation/cleanup failed: ${failures.map(String).join('; ')}`);
    if (completed && !settleNativeDirective(deps, identity)) throw new DirectiveCheckpointError('native continuation lacks correlated completion');
  }

  async settled(): Promise<void> { await Promise.resolve(); await Promise.all(this.active.values()); }
  async dispose(): Promise<void> { this.disposed = true; this.stop.abort(); await this.settled(); }
}

/** Progress owns asynchronous cleanup against the shared registry/storage.
 * Join it first; a failed stage must not skip the other teardown. */
export async function disposeDirectiveResources(progress: Pick<DirectiveProgressService, 'dispose'> | undefined, registry: { dispose(): Promise<void> } | undefined): Promise<void> {
  const failures: unknown[] = [];
  try { await progress?.dispose(); } catch (error) { failures.push(error); }
  try { await registry?.dispose(); } catch (error) { failures.push(error); }
  if (failures.length > 0) throw new AggregateError(failures, `directive progress/registry shutdown failed: ${failures.map(String).join('; ')}`);
}
