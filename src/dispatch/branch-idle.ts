import { spawnSync } from 'node:child_process';
import type { DirectiveRequestRecord, EventRecord, JobRecord, JobSummary, OnboardingProofDebt, PendingRebriefRecord } from '../ledger/api.js';
import { isJobTerminal, type JobStatus } from '../ledger/states.js';
import { LIVE_DIRECTIVE_STATES, type DirectiveState } from '../ledger/directives.js';
import type { WorkRevisionState } from '../review-inputs/amendments.js';
import type { WorktreeLane } from './worktree-port.js';
import { repositoryGitEnv } from './perkins-review/artifacts.js';

/**
 * Branch-idle guard (proven 2026-09-23; cost: two wasted review rounds): a
 * review round must not freeze while a lane is actively working/pushing the
 * target branch — the round races the push and dies obsolete (or delivers a
 * verdict on a superseded head).
 *
 * The rule is enforced at the API and at every review-round entry point, so
 * manual calls, the Silas auto-arm path, and integrations all inherit it.
 * A refusal is HTTP 409 `branch_busy` with the blocking lanes named; the
 * `force: true` flag is the human escape hatch, and forced rounds are tagged
 * in the round manifest and the event log.
 *
 * "Busy" means either:
 *
 * 1. the lane's CURRENT attempt has not delivered: status
 *    dispatched/working/in-review and no `job.delivered` event newer than
 *    the attempt start. The attempt starts at the newest `working` hop —
 *    or, when a PR link flips an OPEN attempt to `in-review` before it
 *    settles, at that flip itself. A settled delivery clears busy even
 *    while the status still reads working or in-review (`delivered` is
 *    the review-ready point, and the refusal's own hint says "wait for lane
 *    delivery"); a `delivered → in-review` flip starts nothing; or
 * 2. the job has an UNRESOLVED re-brief request: any durable pending marker
 *    (`pending_rebriefs`) means target-owned work is in flight — the
 *    re-brief worker's open turn, or a restart-recovered request not yet
 *    reconciled. A status flip to delivered/in-review and a late
 *    `job.delivered` from the pre-re-brief worker cannot clear a newer
 *    request; the marker clears only when the request genuinely settles
 *    (`finalizeRebriefRequest` / boot reconciliation); or
 * 3. a CORRECTION is pending (owner rule 2, 2026-10-08): an accepted
 *    material amendment raised the job's required work revision above the
 *    revision its newest delivery carried. The delivered candidate is
 *    outdated — no review may freeze it until a continuation carrying the
 *    revision delivers. Verification and active writers are covered by the
 *    fences below, so "review begins only after the latest required
 *    revision delivered, verification complete, no active writer" is one
 *    predicate; or
 * 4. a CORRECTIVE delivery owes its verification (owner decision
 *    2026-10-09, option A): the first delivery carrying a new work revision
 *    may be reviewed only after a passing scheduler verification on its
 *    exact head. Ordinary deliveries keep the in-flight check only; or
 * 5. an ONBOARDING heist's newest delivered head has no passing onboarding
 *    proof (#427 PR 1b): code has not yet shown that its manifest sets up
 *    and verifies a fresh clone. Like a pending correction, force never
 *    waives it.
 *
 * Terminal (`merged`/`done`/`binned`) jobs are never busy: a stale marker
 * left on a terminal job must not block an unrelated review or resurrect
 * the job.
 */

export const BRANCH_BUSY_HINT =
  'wait for lane delivery, re-brief request settlement, a continuation delivering the pending contract revision, ' +
  'or a passing verification of a corrective delivery\'s head; or dispatch with force';

/** The hint when a blocker is a pending material correction: force never
 * reviews an obsolete candidate (owner rule 2), so it is not offered. */
export const BRANCH_BUSY_REVISION_HINT =
  'an approved material correction is pending delivery — send ONE continuation carrying the contract revision ' +
  '(the service attaches the amendments); force cannot review an obsolete candidate';

/** The hint when a blocker is an unproven onboarding head (#427 PR 1b):
 * force is not offered, because it cannot stand in for the proof. */
export const BRANCH_BUSY_ONBOARDING_HINT =
  'this onboarding heist\'s manifest has no passing onboarding proof of the head under review — GC proves each ' +
  'delivered head itself and sends a failure back to the minion; force cannot skip the proof';

/** The hint when an onboarding heist's newest delivery names no full
 * commit id: there is no head to prove until the minion delivers again. */
export const BRANCH_BUSY_ONBOARDING_NO_HEAD_HINT =
  'this onboarding heist\'s newest delivery names no full commit id, so GC has no head to prove — the minion must ' +
  'deliver again; force cannot skip the proof';

/** The hint when an onboarding heist has not delivered at all: there is no
 * head to prove until its first delivery. */
export const BRANCH_BUSY_ONBOARDING_NO_DELIVERY_HINT =
  'this onboarding heist has not delivered yet, so GC has no head to prove — wait for the minion\'s delivery; ' +
  'force cannot skip the proof';

/** The hint when an onboarding heist's lane holds uncommitted changes the
 * bmad-review fallback would review: no proof ever ran them. */
export const BRANCH_BUSY_ONBOARDING_UNCOMMITTED_HINT =
  'this onboarding heist\'s lane holds uncommitted changes the proof never ran, and the bmad-review fallback reviews ' +
  'the working tree — the minion must commit, push and deliver them (GC then proves that head) or discard them; ' +
  'force cannot skip the proof';

/** The refusal hint for a blocker set: the unforceable reasons first. An
 * uncommitted lane's hint names a placed path that changed, when one did. */
export function branchBusyHint(blockers: readonly BranchIdleBlocker[]): string {
  if (blockers.some((blocker) => blocker.revision !== undefined)) return BRANCH_BUSY_REVISION_HINT;
  const reasons = new Set(blockers.flatMap((blocker) => (blocker.onboardingProof === undefined ? [] : [blocker.onboardingProof.reason])));
  if (reasons.has('unproven') || reasons.has('failed')) return BRANCH_BUSY_ONBOARDING_HINT;
  if (reasons.has('uncommitted')) {
    const details = blockers.flatMap((blocker) => (blocker.onboardingProof?.detail === undefined ? [] : [blocker.onboardingProof.detail]));
    return details.length === 0 ? BRANCH_BUSY_ONBOARDING_UNCOMMITTED_HINT : `${BRANCH_BUSY_ONBOARDING_UNCOMMITTED_HINT} (${details.join('; ')})`;
  }
  if (reasons.has('no-commit')) return BRANCH_BUSY_ONBOARDING_NO_HEAD_HINT;
  if (reasons.has('no-delivery')) return BRANCH_BUSY_ONBOARDING_NO_DELIVERY_HINT;
  return BRANCH_BUSY_HINT;
}

/** Statuses whose lane may be mid-flight (dispatched = the lane is about to
 * be created and pushed; working = the attempt is open; in-review = a PR
 * link can land mid-attempt before delivery). */
export const BRANCH_BUSY_STATUSES: readonly JobStatus[] = ['dispatched', 'working', 'in-review'];

/** One lane that owns (or is about to own) the reviewed branch. */
export interface BranchIdleBlocker {
  readonly jobId: string;
  readonly status: JobStatus;
  readonly branch: string;
  /** Present when the lane is busy because a material correction is
   * pending delivery (owner rule 2): the revision review requires and the
   * revision the newest delivery carried. */
  readonly revision?: WorkRevisionState;
  /** Present when a corrective delivery still owes its passing
   * verification on this head (owner decision 2026-10-09, option A). */
  readonly verification?: { readonly revision: number; readonly head: string | null };
  /** Present when an onboarding heist's head under review has no passing
   * onboarding proof, with why (#427 PR 1b). Never forceable. */
  readonly onboardingProof?: OnboardingProofDebt;
}

/** The 409 body shape (snake_case: this is the wire contract). */
export interface BranchBusyResponse {
  readonly error: 'branch_busy';
  readonly blockers: readonly {
    readonly job_id: string;
    readonly status: JobStatus;
    readonly branch: string;
    readonly required_revision?: number;
    readonly delivered_revision?: number;
    readonly verification_required_head?: string | null;
    readonly onboarding_proof_required_head?: string | null;
    readonly onboarding_proof_reason?: OnboardingProofDebt['reason'];
  }[];
  readonly hint: string;
}

/** Where the check ran: the arm intake or the freeze (race window close). */
export type BranchIdlePhase = 'arm' | 'freeze';

/** The tag a forced round carries into its frozen manifest. */
export interface BranchIdleTag {
  readonly forced: true;
  readonly targetBranch: string;
  readonly blockers: readonly BranchIdleBlocker[];
}

export function branchBusyPayload(input: {
  readonly targetBranch: string;
  readonly blockers: readonly BranchIdleBlocker[];
}): BranchBusyResponse {
  return {
    error: 'branch_busy',
    blockers: input.blockers.map((blocker) => ({
      job_id: blocker.jobId,
      status: blocker.status,
      branch: blocker.branch,
      ...(blocker.revision !== undefined
        ? { required_revision: blocker.revision.required, delivered_revision: blocker.revision.delivered }
        : {}),
      ...(blocker.verification !== undefined ? { verification_required_head: blocker.verification.head } : {}),
      ...(blocker.onboardingProof !== undefined
        ? { onboarding_proof_required_head: blocker.onboardingProof.head, onboarding_proof_reason: blocker.onboardingProof.reason }
        : {}),
    })),
    hint: branchBusyHint(input.blockers),
  };
}

/** The typed refusal every caller maps to 409. */
export class BranchBusyError extends Error {
  readonly targetBranch: string;
  readonly blockers: readonly BranchIdleBlocker[];
  readonly phase: BranchIdlePhase;

  constructor(targetBranch: string, blockers: readonly BranchIdleBlocker[], phase: BranchIdlePhase) {
    super(
      `branch "${targetBranch}" is busy (${blockers
        .map((blocker) => `${blocker.jobId}: ${blocker.status}`)
        .join(', ')}); ${branchBusyHint(blockers)}`,
    );
    this.name = 'BranchBusyError';
    this.targetBranch = targetBranch;
    this.blockers = blockers;
    this.phase = phase;
  }

  refusal(): BranchBusyResponse {
    return branchBusyPayload({ targetBranch: this.targetBranch, blockers: this.blockers });
  }
}

/** Ledger surface the guard reads (the real LedgerApi satisfies it). */
export interface BranchIdleLedger {
  /** Process-local property ownership is never imported from audit JSON. */
  listJobAdmissions?(jobId: string): readonly string[];
  listJobs(): readonly JobSummary[];
  latestJobEvent(jobId: string, kind: string): EventRecord | null;
  latestCandidateDelivery(jobId: string): EventRecord | null;
  /** Newest-first bounded history; the guard pages back to the `working`
   * hop behind an `in-review` flip. */
  listJobEvents(jobId: string, opts?: { readonly limit?: number }): readonly EventRecord[];
  /** Durable re-brief markers; any row for a job is an unresolved
   * target-owned request (presence is the fact — see laneIsBusy). */
  listPendingRebriefs(opts?: { readonly jobId?: string }): readonly PendingRebriefRecord[];
  /** Accepted directive requests still owing completion (`dispatching` or
   * `admitted`): they may already own the lane before admission lands. */
  listPendingDirectives(opts?: {
    readonly jobId?: string;
    readonly states?: readonly DirectiveState[];
  }): readonly DirectiveRequestRecord[];
  /** True while any retirement continuation hold for the job is unreleased:
   * the lane stays fenced — no review may freeze, no offer may fire. */
  hasOpenDirectiveRecoveryHold(jobId: string): boolean;
  /** True while any verification run for the job is unsettled: it owns the
   * checkout and no review may freeze the same head. */
  hasUnsettledVerificationRun(jobId: string): boolean;
  /** The job's required vs delivered work revision (owner rule 2). */
  workRevisionState(jobId: string): WorkRevisionState;
  /** A corrective delivery's unpaid verification (option A), or null. */
  correctiveVerificationDebt(jobId: string): { readonly revision: number; readonly head: string | null } | null;
  /** An onboarding heist's unproven delivered head (#427 PR 1b), or null. */
  onboardingProofDebt(jobId: string): OnboardingProofDebt | null;
}

/** The pending correction, when one fences the lane: required > delivered
 * (owner rule 2). Terminal jobs never carry one. */
export function pendingWorkRevision(
  ledger: Pick<BranchIdleLedger, 'workRevisionState'>,
  job: Pick<JobRecord, 'id' | 'status'>,
): WorkRevisionState | null {
  if (isJobTerminal(job.status)) return null;
  const state = ledger.workRevisionState(job.id);
  return state.required > state.delivered ? state : null;
}

/** The branch a job lane is created on (worktree manager convention; also
 * the branch a `dispatched` job is about to create). */
export function laneBranch(jobId: string): string {
  return `gru/${jobId}`;
}

/** Normalize a git ref to the branch name it compares as. `refs/heads/x`
 * and `refs/remotes/<remote>/x` both compare as `x` (the lane pushes a
 * local branch whose remote head carries the same name). */
export function normalizeBranch(ref: string): string {
  const trimmed = ref.trim();
  const heads = /^refs\/heads\/(.+)$/u.exec(trimmed);
  if (heads !== null) return heads[1]!;
  const remotes = /^refs\/remotes\/[^/]+\/(.+)$/u.exec(trimmed);
  if (remotes !== null) return remotes[1]!;
  return trimmed;
}

/** The branch an explicit `target_ref` names; null when it names none (a
 * commit pin, or an unresolvable ref) — the caller then keeps the lane's
 * branch as the concerned branch. */
export function branchNameForRef(repoPath: string | null, ref: string): string | null {
  if (repoPath === null) return null;
  let resolved: string;
  try {
    const result = spawnSync(
      'git',
      ['-C', repoPath, 'rev-parse', '--symbolic-full-name', '--verify', ref],
      { encoding: 'utf-8', timeout: 10_000, env: repositoryGitEnv(false) },
    );
    if (result.error !== undefined || result.status !== 0) return null;
    resolved = (result.stdout ?? '').trim();
  } catch {
    return null;
  }
  if (!resolved.startsWith('refs/heads/') && !resolved.startsWith('refs/remotes/')) return null;
  return normalizeBranch(resolved);
}

/** Resolve the branch a review request targets: the branch an explicit
 * `target_ref` names, otherwise the job lane's branch (the default review
 * target), otherwise the convention branch the lane is about to create. */
export function resolveReviewTargetBranch(input: {
  readonly jobId: string;
  readonly targetRef?: string | undefined;
  readonly lanePath: string | null;
  readonly laneBranch: string | null;
}): string {
  const explicit =
    input.targetRef !== undefined && input.targetRef.trim() !== ''
      ? branchNameForRef(input.lanePath, input.targetRef)
      : null;
  if (explicit !== null) return explicit;
  if (input.laneBranch !== null && input.laneBranch.trim() !== '') return normalizeBranch(input.laneBranch);
  return laneBranch(input.jobId);
}

/** The status event immediately before `flipSeq`. A `working → in-review`
 * flip can only follow the `working` hop that started the attempt, so the
 * newest older status event IS that hop. Paged because the ledger exposes
 * only a limit-bounded newest-first window. */
function previousStatusEvent(ledger: BranchIdleLedger, jobId: string, flipSeq: number): EventRecord | null {
  let limit = 200;
  for (;;) {
    const events = ledger.listJobEvents(jobId, { limit });
    const previous = events.find((event) => event.seq < flipSeq && event.kind === 'job.status');
    if (previous !== undefined) return previous;
    // Fewer rows than requested means the history is exhausted.
    if (events.length < limit || limit >= 12_800) return null;
    limit *= 4;
  }
}

/** The job's status event with exactly this seq, found by paging the
 * newest-first history (the ledger exposes only a limit-bounded window);
 * null when it is not in the reachable history. */
export function jobStatusEventAtSeq(ledger: Pick<BranchIdleLedger, 'listJobEvents'>, jobId: string, seq: number): EventRecord | null {
  let limit = 200;
  for (;;) {
    const events = ledger.listJobEvents(jobId, { limit });
    const found = events.find((event) => event.seq === seq && event.kind === 'job.status');
    if (found !== undefined) return found;
    if (events.length < limit || limit >= 12_800 || (events.at(-1)?.seq ?? 0) < seq) return null;
    limit *= 4;
  }
}

/** The attempt a `→ working` hop belongs to: its own, unless it is a
 * refused review round's restore — that resumes the attempt the round
 * interrupted (nothing ran on the lane, so the delivery that settled it
 * still does). */
function workingHopAttemptStart(hop: EventRecord): number {
  const payload = typeof hop.payload === 'object' && hop.payload !== null
    ? (hop.payload as { restoredAfterRound?: unknown; attemptStartSeq?: unknown })
    : {};
  const resumed = payload.attemptStartSeq;
  return typeof payload.restoredAfterRound === 'string' && typeof resumed === 'number' &&
    Number.isSafeInteger(resumed) && resumed < hop.seq ? resumed : hop.seq;
}

/** Seq of the job's current attempt start (0 when none is open). The
 * start is the newest `job.status → working` hop, or — when a PR link
 * moves the job to `in-review` BEFORE its turn settles — the `working` hop
 * immediately behind that flip: the flip belongs to the still-open
 * attempt, not the absence of one. A `delivered → in-review` flip starts
 * nothing. Every other latest-status shape starts nothing. */
export function openAttemptStartSeq(ledger: BranchIdleLedger, jobId: string): number {
  const latest = ledger.latestJobEvent(jobId, 'job.status');
  if (latest === null) return 0;
  const payload = typeof latest.payload === 'object' && latest.payload !== null
    ? (latest.payload as { from?: unknown; to?: unknown })
    : {};
  if (payload.to === 'working') return workingHopAttemptStart(latest);
  if (payload.to === 'in-review' && payload.from === 'working') {
    const hop = previousStatusEvent(ledger, jobId, latest.seq);
    if (hop !== null) return workingHopAttemptStart(hop);
    // The status history is unreachable past the page cap. A delivery newer
    // than the flip settles the attempt the flip belongs to, so the lane
    // clears; otherwise fail closed and treat the attempt as open (a later
    // delivery clears it — never a permanent busy).
    const delivered = ledger.latestCandidateDelivery(jobId);
    return delivered !== null && delivered.seq > latest.seq ? 0 : Number.MAX_SAFE_INTEGER;
  }
  return 0;
}

/** Newest explicit repair start that need not flip status: an admitted
 * directive turn (`silas.directive-sent`) or a claimed provider
 * continuation (`provider.recovery-claimed`). The digest's stalled-phase
 * detector reads the same events; review admission must not arm on a head
 * whose repair is still open (issue #162). */
export function latestRepairStartSeq(ledger: Pick<BranchIdleLedger, 'latestJobEvent'>, jobId: string): number {
  let newest = 0;
  for (const kind of ['silas.directive-sent', 'provider.recovery-claimed']) {
    const event = ledger.latestJobEvent(jobId, kind);
    if (event !== null && event.seq > newest) newest = event.seq;
  }
  return newest;
}

/** The busy predicate: the attempt is open and has not delivered yet, or a
 * newer re-brief request is still unresolved. */
export function laneIsBusy(ledger: BranchIdleLedger, job: JobSummary): boolean {
  // Terminal lanes are never busy: the marker retirement lane owns stale
  // terminal markers, and they must not block anything in the meantime.
  if (isJobTerminal(job.status)) return false;
  if (ledger.listJobAdmissions?.(job.id).some((kind) => kind.startsWith('property '))) return true;
  // An unresolved re-brief fences the lane regardless of delivery or status:
  // the worker's turn may push a new head after this check. Deliberately
  // presence-based — a late delivery event from the previous worker cannot
  // answer a newer request, so it must not release this fence.
  if (ledger.listPendingRebriefs({ jobId: job.id }).length > 0) return true;
  // A material correction accepted after the newest delivery makes that
  // candidate outdated (owner rule 2): no status, delivery or head fact
  // releases this fence — only a delivery carrying the revision does.
  if (pendingWorkRevision(ledger, job) !== null) return true;
  // A corrective delivery is reviewed only on a verified head (option A).
  if (ledger.correctiveVerificationDebt(job.id) !== null) return true;
  // An onboarding heist is reviewed only on a proven head (#427 PR 1b).
  if (ledger.onboardingProofDebt(job.id) !== null) return true;
  // An accepted directive request may already be prompting a writer before
  // its admission event lands: review must not arm on that head (issue #162).
  if (ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES }).length > 0) return true;
  // A retirement's continuation hold is the same runtime fence for a request
  // whose control ownership was closed without completion: no review may arm
  // on the lane until a fresh accepted request supersedes the hold.
  if (ledger.hasOpenDirectiveRecoveryHold(job.id)) return true;
  // A verification run owns the checkout for its whole life; a review must
  // not freeze the head it is verifying.
  if (ledger.hasUnsettledVerificationRun(job.id)) return true;
  const delivered = ledger.latestCandidateDelivery(job.id);
  // A repair admitted after the delivery keeps the lane busy even when no
  // status hop recorded it, and even while the stale status still reads
  // `delivered` (a claimed provider continuation) — fallback and recovery
  // flows do not always flip the row.
  if (delivered !== null && delivered.seq <= latestRepairStartSeq(ledger, job.id)) return true;
  if (!BRANCH_BUSY_STATUSES.includes(job.status)) return false;
  if (delivered === null) return true;
  return delivered.seq <= openAttemptStartSeq(ledger, job.id);
}

/** Every busy lane whose branch is the reviewed target. The reviewed job is
 * NOT exempt: its own lane is the primary race — a fix loop re-opened the
 * branch and the arm must wait for that attempt to deliver. A linked PR's
 * head ref is the lane branch ONLY when the lane follows the manager's
 * push discipline (open on `gru/<jobId>`, push that branch). A rebase or
 * salvage lane that checks out its own branch and pushes a FOREIGN PR
 * branch is not detectable from the registry today (g25/#121): the guard
 * compares recorded lane branches, and no declared push target exists. A
 * `dispatched` job without a registry row yet compares as the branch it is
 * about to create. Terminal jobs are never busy. */
export function findBusyLanes(input: {
  readonly ledger: BranchIdleLedger;
  readonly lanes: readonly WorktreeLane[];
  readonly targetBranch: string;
  /** Status to evaluate the reviewed job with instead of its live row: the
   * round's own working→in-review flip is bookkeeping and must not mask the
   * lane it moved. The attempt start resolves from the ledger's status
   * history, so the flip itself never counts as an open attempt. */
  readonly reviewedStatus?: { readonly jobId: string; readonly status: JobStatus } | undefined;
}): readonly BranchIdleBlocker[] {
  const target = normalizeBranch(input.targetBranch);
  const blockers: BranchIdleBlocker[] = [];
  for (const job of input.ledger.listJobs()) {
    // A historical pre-review status is only valid while the job is still
    // nonterminal. A concurrent done/merged transition is authoritative.
    if (isJobTerminal(job.status)) continue;
    const status =
      input.reviewedStatus !== undefined && input.reviewedStatus.jobId === job.id
        ? input.reviewedStatus.status
        : job.status;
    if (!laneIsBusy(input.ledger, { ...job, status })) continue;
    const jobLanes = input.lanes.filter((candidate) => candidate.kind === 'job' && candidate.jobId === job.id);
    const lane = jobLanes.find((candidate) => candidate.status !== 'swept') ?? jobLanes[0];
    const branch =
      lane !== undefined && lane.branch !== null && lane.branch.trim() !== ''
        ? normalizeBranch(lane.branch)
        : laneBranch(job.id);
    if (branch !== target) continue;
    const revision = pendingWorkRevision(input.ledger, job);
    // A verification debt only matters once no revision is pending: an
    // outdated head is never verified for review.
    const verification = revision === null ? input.ledger.correctiveVerificationDebt(job.id) : null;
    const onboardingProof = input.ledger.onboardingProofDebt(job.id);
    blockers.push({
      jobId: job.id, status, branch,
      ...(revision !== null ? { revision } : {}),
      ...(verification !== null ? { verification } : {}),
      ...(onboardingProof !== null ? { onboardingProof } : {}),
    });
  }
  return blockers;
}

/** The identity of the work that owns one job's lane at a moment: which
 * attempt, which repair, which pending directive / re-brief requests and
 * which verification debt or run. A forced review (#267) snapshots this at
 * its arm for every blocker it overrides; later work on the same job is a
 * different generation and was never authorized. */
export interface BranchIdleWorkGeneration {
  readonly branch: string;
  readonly deliverySeq: number;
  readonly directiveSeq: number;
  readonly providerRecoverySeq: number;
  readonly attemptStartSeq: number;
  readonly repairStartSeq: number;
  readonly directiveIds: readonly string[];
  readonly rebriefIds: readonly string[];
  readonly verification: { readonly revision: number; readonly head: string | null } | null;
  /** Newest verification run start/request: a new run is new work. */
  readonly verificationRunSeq: number;
}

/** What one forced request authorized at its arm, per job (in memory only;
 * never carried into an automatic retry). */
export type ForceAuthorization = ReadonlyMap<string, BranchIdleWorkGeneration>;

export function branchIdleWorkGeneration(ledger: BranchIdleLedger, jobId: string, branch: string): BranchIdleWorkGeneration {
  let verificationRunSeq = 0;
  for (const kind of ['verification.requested', 'verification.started']) {
    verificationRunSeq = Math.max(verificationRunSeq, ledger.latestJobEvent(jobId, kind)?.seq ?? 0);
  }
  return {
    branch: normalizeBranch(branch),
    deliverySeq: ledger.latestJobEvent(jobId, 'job.delivered')?.seq ?? 0,
    directiveSeq: ledger.latestJobEvent(jobId, 'silas.directive-sent')?.seq ?? 0,
    providerRecoverySeq: ledger.latestJobEvent(jobId, 'provider.recovery-claimed')?.seq ?? 0,
    attemptStartSeq: openAttemptStartSeq(ledger, jobId),
    repairStartSeq: latestRepairStartSeq(ledger, jobId),
    directiveIds: ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).map((entry) => entry.requestId).sort(),
    rebriefIds: ledger.listPendingRebriefs({ jobId }).map((entry) => entry.id).sort(),
    verification: ledger.correctiveVerificationDebt(jobId),
    verificationRunSeq,
  };
}

/** Snapshot the generation of every job the force overrides at its arm. */
export function snapshotForceAuthorization(
  ledger: BranchIdleLedger,
  blockers: readonly Pick<BranchIdleBlocker, 'jobId' | 'branch'>[],
): ForceAuthorization {
  return new Map(blockers.map((blocker) => [blocker.jobId, branchIdleWorkGeneration(ledger, blocker.jobId, blocker.branch)] as const));
}

/** Does the arm-time snapshot cover this blocker? Only work that already
 * existed then does: nothing newer may have started, and every pending
 * request now must have been pending at the arm. A pending material
 * correction (owner rule 2) and an unproven onboarding head (#427 PR 1b)
 * are never covered. */
export function forceCoversBlocker(
  ledger: BranchIdleLedger,
  authorization: ForceAuthorization,
  blocker: BranchIdleBlocker,
  now = branchIdleWorkGeneration(ledger, blocker.jobId, blocker.branch),
): boolean {
  const armed = authorization.get(blocker.jobId);
  if (armed === undefined || blocker.revision !== undefined || blocker.onboardingProof !== undefined ||
    ledger.listJobAdmissions?.(blocker.jobId).some((kind) => kind.startsWith('property '))) return false;
  return now.branch === armed.branch &&
    now.deliverySeq <= armed.deliverySeq &&
    now.directiveSeq <= armed.directiveSeq &&
    now.providerRecoverySeq <= armed.providerRecoverySeq &&
    now.attemptStartSeq <= armed.attemptStartSeq &&
    now.repairStartSeq <= armed.repairStartSeq &&
    now.verificationRunSeq <= armed.verificationRunSeq &&
    now.directiveIds.every((id) => armed.directiveIds.includes(id)) &&
    now.rebriefIds.every((id) => armed.rebriefIds.includes(id)) &&
    (now.verification === null ||
      (armed.verification !== null && now.verification.revision === armed.verification.revision &&
        now.verification.head === armed.verification.head));
}
