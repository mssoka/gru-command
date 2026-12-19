import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SilasConfig } from '../config.js';
import type { EventBus } from '../events/bus.js';
import type {
  AgentRecord,
  DecisionRecord,
  DirectiveRequestRecord,
  EventRecord,
  JobStatus,
  JobSummary,
  LedgerApi,
  OnboardingProofDebt,
  PendingRebriefRecord,
  ProviderWaitRecord,
  RoundRecord,
} from '../ledger/api.js';
import { LIVE_DIRECTIVE_STATES, type DirectiveState } from '../ledger/directives.js';
import { isJobTerminal, jobTerminalSince, type TerminalJobStatus } from '../ledger/states.js';
import { isReportDeliverable } from '../ledger/obligations.js';
import type { LogLevel } from '../logger.js';
import { DECISION_SURFACE_SAME_BLOCKER, fileOfLocation, sameBlockerDecisionRequest } from '../decisions/questions.js';
import type { DecisionService } from '../decisions/types.js';
import { jobStatusEventAtSeq, openAttemptStartSeq, pendingWorkRevision } from './branch-idle.js';
import type { JobAmendmentRecord, WorkRevisionState } from '../review-inputs/amendments.js';
import type { AgentHandle, SpawnOptions } from '../runtime/types.js';
import type { AgentSupervisionView } from '../supervision/supervisor.js';
import type { GitHubPollTickResult } from './github-poll.js';
import type { GitLabPollTickResult } from './gitlab-poll.js';
import { BRANCH_STATE_EVENT } from './github-poll.js';
import { currentGitLabConflict } from './gitlab-conflict.js';
import { parseGitLabMrLink } from './review-path.js';
import { pendingRecoveryRows } from '../provider-recovery/sensor.js';
import { pendingPublicationAttempt } from './publication-evidence.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Silas ops driver (EPICS E8 follow-through; owner ruling 2026-09-21).
 *
 * Silas is the hosted ops session (supervised slot `silas-ops`, the
 * gru-main / bob-consolidator pattern). This module is his watchtower and
 * alarm clock — never his hand:
 *
 * - It watches the ledger event bus (job delivered, minion error, round
 *   verdict) and wakes the silas slot on the events that matter. The
 *   delivery of a report-type job is not one of them (issue #643): it
 *   ticks and runs the deterministic pass, and stops there.
 * - A config-driven periodic sweep computes a compact digest of actionable
 *   states (delivered without PR; PR awaiting an up-to-date review round;
 *   a NEEDS CHANGES verdict awaiting follow-through, with same-blocker
 *   recurrence analysis; working lanes whose minion has gone idle) and
 *   wakes Silas only when the digest is non-empty.
 * - A config-driven fast poll (`[silas] poll_interval_ms`, default 60 s;
 *   0 disables) observes tracked branches through authenticated `gh api`
 *   (POLL-ONLY — the webhook route is descoped) and mechanically applies
 *   the GitHub state-change mappings: a merged PR closes its lane, a
 *   conflicting PR cascades an fyi notification (mechanical tier — Silas
 *   coordinates the conflict integration); CI failure posts a tiered
 *   notification with the run URL; CI green records the
 *   review-gate signal event. Dedupe is by observed state-change; the tier
 *   ladder and the wake kinds are unchanged.
 * - Concurrency follows the decisions runtime's one-slot replay: a trigger
 *   arriving mid-turn is never dropped and never stacks — only the LATEST
 *   queued trigger runs after the open turn settles.
 * - Silas acts through the service's own authenticated ops surface
 *   (`/api/silas/*` plus the dispatch pr/review endpoints); this driver
 *   performs no actions itself. The wake prompt carries the operating
 *   skills (`resources/silas-skills/`) — the files are the in-repo source,
 *   injection is the delivery mechanism, so a clean install needs nothing
 *   else on disk.
 *
 * There is NO hard round cap: while blockers evolve, the loop continues.
 * Only the recurrence ladder below intervenes, and escalation — never an
 * endless loop — is the terminal rung.
 */

// ------------------------------------------------------------------
// Recurrence policy (pure, pinned by tests)
// ------------------------------------------------------------------

/** One review finding as the digest consumes it (the blocker subset of a
 * consolidated Perkins report; the fallback gate's findings share shape). */
export interface RoundBlocker {
  readonly category: string;
  readonly title: string;
  readonly location: string;
  /** Quoted snippet from the finding, when the report carried one. NOT
   * part of the base fingerprint (it churns every round) — it only breaks
   * same-key ties inside roundBlockerKeys. */
  readonly evidence?: string;
  /** The reviewer's recommended fix, when the report carried one. The
   * autopilot's templated directive (issue #243) is the only consumer: a
   * bullet without one refuses and leaves the row to LLM Silas. Never
   * part of the fingerprint or of the digest row's decision projection. */
  readonly recommendedFix?: string;
  /** Severity and detail ride along when the source report carries them —
   * they are PROJECTED OUT of the digest rows (kept byte-stable below)
   * but the #224 same-blocker shadow ask uses the fuller facts so its
   * request state matches the labelled extractor's exactly. */
  readonly severity?: string;
  readonly detail?: string;
}

export type RecurrenceAdvice = 'monitor' | 'directive' | 'rebrief' | 'escalate';

/**
 * Stable location identity for a blocker: the file path with any
 * line-position suffix stripped. A repair edit above a blocker shifts its
 * line numbers, and a line-bearing identity would mint a new fingerprint
 * every round — silently resetting the recurrence ladder (issue #216).
 * Strips a trailing `:<line>`, `:<start>-<end>` or `#L…` marker (bare or
 * `#L<start>-L<end>`), normalizes path separators to `/`, and lowercases.
 * Pads first: the findings parsers accept surrounding whitespace without
 * trimming it, and `"src/a.ts:42 "` must strip its suffix just the same.
 */
export function blockerLocationKey(location: string): string {
  return location
    .trim()
    .replace(/\\+/gu, '/')
    .replace(/(?:#L\d+(?:-L\d+)?|:\d+(?:-\d+)?)$/u, '')
    .toLowerCase()
    .trim();
}

/** Deterministic 32-bit FNV-1a, hex — collision tie-breaks only; never a
 * security primitive. Pure so recomputed identities stay stable. */
function evidenceHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Canonical blocker identity: the same defect resurfaces across review
 * rounds with reworded prose, so the fingerprint normalizes the finding's
 * category and title (case and whitespace collapsed) and keys the
 * location by FILE PATH ONLY (see blockerLocationKey) — line numbers move
 * with every edit above the defect and must not reset its streak
 * (issue #216). Evidence is deliberately excluded — it changes every
 * round. Known limit: a reworded title still mints a new fingerprint;
 * semantic matching is #224's surface, not this one's.
 */
export function blockerFingerprint(blocker: RoundBlocker): string {
  const norm = (value: string): string => value.toLowerCase().replace(/\s+/gu, ' ').trim();
  return [norm(blocker.category), blockerLocationKey(blocker.location), norm(blocker.title)].join('::');
}

/**
 * Per-blocker identity keys for one round's blockers, in input order. The
 * base key is blockerFingerprint; when one base key is shared (same file,
 * category and title — distinct defects that would otherwise collide and
 * merge, one dropped by the digest's dedupe), members carrying
 * distinguishable evidence get a `::ev-<hash>` tie-break suffix (the
 * issue's optional step 4). Evidence participates ONLY inside a colliding
 * group — a non-colliding blocker's key never sees evidence, so evidence
 * churn between rounds can never reset a streak. Members with no evidence,
 * or equal normalized evidence, keep the base key and merge downstream —
 * that merge is the documented limit.
 */
export function roundBlockerKeys(blockers: readonly RoundBlocker[]): string[] {
  const norm = (value: string): string => value.toLowerCase().replace(/\s+/gu, ' ').trim();
  const baseKeys = blockers.map((blocker) => blockerFingerprint(blocker));
  const counts = new Map<string, number>();
  for (const key of baseKeys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return baseKeys.map((base, index) => {
    if ((counts.get(base) ?? 0) <= 1) return base;
    const evidence = blockers[index]?.evidence;
    const normalized = typeof evidence === 'string' ? norm(evidence) : '';
    return normalized === '' ? base : `${base}::ev-${evidenceHash(normalized)}`;
  });
}

/**
 * How many CONSECUTIVE verdict rounds (newest first) contain this exact
 * blocker fingerprint. A blocker absent from any round breaks the streak —
 * which is the ruling's "evolving blockers keep looping": a new or changed
 * blocker counts from one again and the loop continues unbounded.
 */
export function consecutiveRecurrence(fingerprint: string, roundsNewestFirst: readonly (readonly RoundBlocker[])[]): number {
  let count = 0;
  for (const round of roundsNewestFirst) {
    if (roundBlockerKeys(round).includes(fingerprint)) count += 1;
    else break;
  }
  return count;
}

/**
 * One rung of the recurrence ladder (owner ruling, defaults 2/3/4):
 * same canonical blocker twice → fix directive; third → re-brief a fresh
 * minion; fourth → escalation. Advisory-deterministic: the digest names
 * the rung, Silas executes it through the ops surface.
 */
export function adviseRecurrence(
  consecutiveRounds: number,
  thresholds: Pick<SilasConfig, 'directiveAt' | 'rebriefAt' | 'escalateAt'>,
): RecurrenceAdvice {
  if (consecutiveRounds >= thresholds.escalateAt) return 'escalate';
  if (consecutiveRounds >= thresholds.rebriefAt) return 'rebrief';
  if (consecutiveRounds >= thresholds.directiveAt) return 'directive';
  return 'monitor';
}

/**
 * The action for a blocker on an UNHANDLED changes-requested verdict (the
 * digest lists a verdict only while no silas rung has landed after it).
 * This is NOT the recurrence ladder alone: a blocker on its FIRST verdict
 * still gets the first fix directive — the verdict must be handed to the
 * implementing minion, or the lane never re-opens, no second round can
 * exist, and the 2/3/4 ladder is unreachable. Recurrences then climb the
 * ladder unchanged (directive → re-brief → escalate).
 */
export function adviseFollowThrough(
  consecutiveRounds: number,
  thresholds: Pick<SilasConfig, 'directiveAt' | 'rebriefAt' | 'escalateAt'>,
): RecurrenceAdvice {
  if (consecutiveRounds <= 0) return 'monitor';
  const recurrence = adviseRecurrence(consecutiveRounds, thresholds);
  return recurrence === 'monitor' ? 'directive' : recurrence;
}

// Same-blocker identity candidates (issue #224). -----------------------------

/** Upper bound on same-blocker candidate pairs per digest build. The
 * ladder logic is untouched; this only bounds how many shadow asks one
 * sweep can enqueue. */
export const SAME_BLOCKER_PAIR_CAP = 8;

export interface SameBlockerPair {
  readonly prior: RoundBlocker;
  readonly current: RoundBlocker;
}

/**
 * Candidate pairs for the same-blocker identity surface (issue #224):
 * pairs whose #216 base fingerprints DIFFER but whose file and category
 * overlap — exactly the ambiguity the deterministic ladder cannot
 * resolve, so the question "same underlying defect?" is meaningful.
 * Prior rounds are searched newest-first; one prior match per current
 * blocker (deduped by base fingerprint); capped. Pure.
 */
export function sameBlockerPairs(
  latest: readonly RoundBlocker[],
  priorRoundsNewestFirst: readonly (readonly RoundBlocker[])[],
  cap: number = SAME_BLOCKER_PAIR_CAP,
): SameBlockerPair[] {
  const pairs: SameBlockerPair[] = [];
  const seenCurrent = new Set<string>();
  for (const blocker of latest) {
    if (pairs.length >= cap) break;
    const fingerprint = blockerFingerprint(blocker);
    if (seenCurrent.has(fingerprint)) continue;
    seenCurrent.add(fingerprint);
    const file = fileOfLocation(blocker.location);
    for (const round of priorRoundsNewestFirst) {
      const prior = round.find((candidate) =>
        blockerFingerprint(candidate) !== fingerprint &&
        candidate.category === blocker.category &&
        fileOfLocation(candidate.location) === file,
      );
      if (prior !== undefined) {
        pairs.push({ prior, current: blocker });
        break;
      }
    }
  }
  return pairs;
}

// ------------------------------------------------------------------
// Digest (the four actionable states)
// ------------------------------------------------------------------

/** Ledger surface the digest reads (the real LedgerApi satisfies it). */
export interface DigestLedger {
  listJobs(): readonly JobSummary[];
  getJob(id: string): JobSummary | null;
  listRounds(jobId: string): readonly RoundRecord[];
  listJobEvents(jobId: string, opts?: { limit?: number }): readonly EventRecord[];
  /** Job events restricted to an explicit kind set (newest first) — the
   * verification follow-through read rides this so unrelated job traffic
   * cannot age the observed kind out of a fixed window. */
  listJobEventsByKinds(jobId: string, kinds: readonly string[], opts?: { limit?: number; beforeSeq?: number }): readonly EventRecord[];
  /** The newest event per (kind, scope): the per-scope verification
   * reduction without a newest-N window. */
  latestJobEventsByPayloadScope(
    jobId: string,
    kinds: readonly string[],
  ): readonly EventRecord[];
  /** Exact multi-payload identity query (retirement fences): found however
   * much newer same-kind traffic carries other identities. With
   * `ignoreLaneMoved`, a `verification.completed` record carrying
   * `lane_moved: true` does not match (#717). */
  hasJobEventWithPayloadValues(
    jobId: string,
    kinds: readonly string[],
    values: readonly { readonly key: string; readonly value: string }[],
    sinceSeq: number,
    ignoreLaneMoved?: boolean,
  ): boolean;
  latestJobEvent(jobId: string, kind: string): EventRecord | null;
  latestCandidateDelivery(jobId: string): EventRecord | null;
  latestRoundEvent(roundId: string, kind: string): EventRecord | null;
  listAgents(): readonly AgentRecord[];
  /** Implementer minions only (Gru ruling 2026-09-29): review-only
   * sessions never win a digest pick. */
  listImplementerMinions(jobId: string): readonly AgentRecord[];
  /** Durable re-brief markers; any row for a job is an unresolved request
   * that fences the job's review-eligibility rows (see the digest below). */
  listPendingRebriefs(opts?: { readonly jobId?: string }): readonly PendingRebriefRecord[];
  /** The job's required vs delivered work revision (owner rule 2). */
  workRevisionState(jobId: string): WorkRevisionState;
  /** A corrective delivery's unpaid verification (option A), or null. */
  correctiveVerificationDebt(jobId: string): { readonly revision: number; readonly head: string | null } | null;
  /** An onboarding heist's unproven delivered head (#427 PR 1b), or null:
   * GC proves it itself, so the digest owes no row for it, only no review. */
  onboardingProofDebt(jobId: string): OnboardingProofDebt | null;
  /** Accepted amendments (version order): the revision-continuation row
   * names the material versions its one continuation carries. */
  listJobAmendments(jobId: string): readonly JobAmendmentRecord[];
  /** Accepted directive requests still owing completion (`dispatching` or
   * `admitted`). Presence is the lane's single-writer fence: no competing
   * continuation may be offered while one may still be driving the lane. */
  listPendingDirectives(opts?: {
    readonly jobId?: string;
    readonly states?: readonly DirectiveState[];
  }): readonly DirectiveRequestRecord[];
  /** True while a retirement's continuation hold is unreleased: the lane is
   * fenced exactly like a live request — no competing continuation may be
   * offered, armed or woken until a fresh accepted request supersedes it. */
  hasOpenDirectiveRecoveryHold(jobId: string): boolean;
  listDirectiveRecoveryHolds: LedgerApi['listDirectiveRecoveryHolds'];
  providerWaitRetirementIdentity: LedgerApi['providerWaitRetirementIdentity'];
  getProviderWait(id: string): ProviderWaitRecord | null;
  /** Tracked child workers (issue #161/#117): the releaseEligible sweep-ack
   * row fences on non-terminal children exactly like the release endpoint's
   * own refusal — the digest never offers a release that would 409. */
  listChildWorkers(opts?: {
    readonly jobId?: string;
    readonly parentAgentId?: string;
  }): readonly { readonly id: string; readonly jobId: string; readonly resultState: unknown }[];
  /** True while any verification run for the job is unsettled (its newest
   * open event is newer than the same run's newest terminal event). */
  hasUnsettledVerificationRun(jobId: string): boolean;
  listProviderWaits?(opts?: { status?: string }): readonly unknown[];
  listPendingProviderRecoveries?(): readonly unknown[];
  /** Active decision rows (issue #218): exact verification-failure
   * dismissals retire repair attention, never verification debt. The sweep
   * gate also wakes on a passed `recheckAt`. An absent reader grants no
   * dismissal. */
  listDecisions?(opts?: {
    readonly subject?: string;
    readonly activeOnly?: boolean;
    readonly limit?: number;
    readonly offset?: number;
  }): readonly Pick<DecisionRecord, 'id' | 'decision' | 'covers' | 'basisFingerprint' | 'recheckAt'>[];
}

/** Blockers of one round, with an explicit loud note instead of a silent
 * empty when the consolidated report cannot be read. */
export interface RoundBlockersResult {
  readonly blockers: readonly RoundBlocker[];
  readonly note: string | null;
}

export type BlockersForRound = (roundId: string) => Promise<RoundBlockersResult>;

/**
 * Default blockers port: read the round's consolidated Perkins report via
 * the artifact directory its `round.perkins-review` event recorded. A
 * missing/unreadable report is loud IN the digest, never a throw — one
 * damaged artifact must not blind the whole sweep.
 */
export function consolidatedBlockersFor(ledger: DigestLedger): BlockersForRound {
  return (roundId: string): Promise<RoundBlockersResult> => {
    try {
      const event = ledger.latestRoundEvent(roundId, 'round.perkins-review');
      const directory =
        typeof event?.payload === 'object' && event.payload !== null
          ? (event.payload as { artifactDirectory?: unknown }).artifactDirectory
          : undefined;
      if (typeof directory !== 'string' || directory === '') {
        return Promise.resolve({ blockers: [], note: 'no consolidated report recorded for this round' });
      }
      const file = join(directory, 'consolidated.json');
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { findings?: unknown };
      if (!Array.isArray(parsed.findings)) {
        return Promise.resolve({ blockers: [], note: `consolidated report ${file} has no findings array` });
      }
      const blockers = (parsed.findings as unknown[])
        .map((finding) => finding as Partial<RoundBlocker> & { severity?: unknown; detail?: unknown; deferredFollowup?: unknown })
        // A finding deferred by the Stage-5 convergence rule is a recorded
        // follow-up that cannot hold the PR; it must not feed the blocker
        // recurrence ladder or a release-blocker fix directive.
        .filter((finding) => finding.severity === 'blocker' && finding.deferredFollowup !== true)
        .map((finding) => ({
          category: String(finding.category ?? ''),
          title: String(finding.title ?? ''),
          location: String(finding.location ?? ''),
          // The severity filter above guarantees 'blocker'; carrying it
          // keeps the #224 ask state identical to the labelled
          // extractor's, which always includes the field.
          severity: 'blocker',
          ...(typeof finding.evidence === 'string' && finding.evidence.trim() !== ''
            ? { evidence: finding.evidence }
            : {}),
          ...(typeof finding.detail === 'string' && finding.detail.trim() !== ''
            ? { detail: finding.detail }
            : {}),
          // The reviewer's recommended fix (issue #243): carried for the
          // autopilot's templated directive only — out of the fingerprint
          // and out of the digest row projection, so provenance and the
          // wake gate stay byte-stable. The consolidated report writes the
          // finding field as `recommended_fix` (perkins-review types).
          ...(typeof (finding as { recommended_fix?: unknown }).recommended_fix === 'string' &&
          ((finding as { recommended_fix?: string }).recommended_fix ?? '').trim() !== ''
            ? { recommendedFix: (finding as { recommended_fix: string }).recommended_fix }
            : {}),
        }));
      return Promise.resolve({ blockers, note: null });
    } catch (error) {
      return Promise.resolve({ blockers: [], note: `blockers unavailable: ${String(error).slice(0, 200)}` });
    }
  };
}

export interface DigestRecurringBlocker extends RoundBlocker {
  readonly fingerprint: string;
  readonly consecutiveRounds: number;
  readonly advice: RecurrenceAdvice;
}

export interface DeliveredWithoutPrRow {
  readonly jobId: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly lanePath: string | null;
  readonly minionSessionFile: string | null;
  readonly deliveredAt: string | null;
  /** Rounds that already ran on this job and aborted unlinked (#488): the
   * PR is registered only; any review still owed is offered by row (2). */
  readonly abortedRounds: number;
}

export interface PrWithoutReviewRow {
  readonly jobId: string;
  readonly repo: string;
  readonly prUrl: string;
  readonly priorRounds: number;
  /** Only these service-restart aborts are known-safe mechanical re-arms. */
  readonly cleanAbort?: { readonly roundId: string; readonly ruleId: 'clean-abort-service-restart' };
}

export interface VerdictAwaitingDirectiveRow {
  readonly jobId: string;
  readonly repo: string;
  readonly roundId: string;
  readonly roundSeq: number;
  readonly verdict: string;
  readonly blockerCount: number;
  readonly blockersNote: string | null;
  readonly recurringBlockers: readonly DigestRecurringBlocker[];
}

export interface StalledWorkingRow {
  readonly jobId: string;
  readonly repo: string;
  readonly minionId: string | null;
  readonly minionState: string | null;
  readonly lastActivity: string | null;
  readonly idleMs: number;
}

export interface MinionErrorRow {
  readonly jobId: string;
  readonly repo: string;
  readonly error: string;
  readonly at: string | null;
}

/** A lane whose newest completed verification FAILED and no repair rung
 * has landed since (issue #163): the next step is a repair decision routed
 * through the existing directive machinery, never an unchanged-head green
 * rerun. Retires on a repair rung, a newer verification activity for the
 * same scope, or a later PASS. */
export interface VerificationFailureRow {
  readonly jobId: string;
  readonly repo: string;
  readonly scope: string | null;
  readonly runId: string | null;
  readonly head: string | null;
  readonly at: string | null;
  readonly detail: string;
}

/** A verification submission whose queue wait timed out (issue #163):
 * capacity, not the lane, answered. The row asks for reconsideration at
 * the same head — never an automatic rerun, never a detached watcher.
 * Retires when a newer verification activity lands for the same scope or
 * the lane is terminal. */
export interface VerificationWaitingRow {
  readonly jobId: string;
  readonly repo: string;
  readonly scope: string | null;
  readonly requestId: string | null;
  /** The head pinned at submission (null when the timeout predates the
   * head-recording form); re-submission must target exactly this head. */
  readonly head: string | null;
  readonly waitMs: number | null;
  readonly at: string | null;
}

/** A provider-recovered lane awaiting its guarded continuation claim
 * (provider-recovery sensor): Silas drives these through the recovery
 * claim endpoint — one continuation per claim, fan-out after actual model
 * progress. */
export interface ProviderRecoveryPendingRow {
  readonly waitId: string;
  readonly jobId: string | null;
  readonly slotId: string | null;
  readonly route: string;
  readonly recoveredAt: string;
}

/** An open PR whose head conflicts with its base: Silas's mechanical work,
 * derived from the registered provider's current evidence. Suppressed while any accepted operation
 * owns the lane (a live directive, a pending re-brief, an in-flight
 * verification) or a conflict-integration directive for this exact head
 * has landed after the conflict — uncertain ownership fails closed to no
 * row. */
export interface ConflictingPrRow {
  readonly jobId: string;
  readonly repo: string;
  readonly branch: string | null;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly headSha: string | null;
  /** First observed dirty cursor for a GitHub head, or first proved GitLab
   * conflict in the current head's episode. */
  readonly firstSeenAt: string | null;
  /** GitLab only: first proved observation of the current MR/head episode. */
  readonly gitlabEpisodeStartSeq?: number;
}

/** A terminal job (merged/done/binned) still holding its own lane worktree
 * (issue #117, g21): the sweep-ack rule's firing surface. Swept-only work
 * now APPEARS in the digest — Silas releases the lane through the worktree
 * surface with `by=silas` + `rule_id=sweep-ack`, and the release records
 * `silas.lane-released` on the job. Fenced while non-terminal child
 * workers exist (the release would refuse, issue #161) — the fence mirrors
 * the endpoint's own durable-record check, and uncertain ledger state
 * fails closed to no row. Where GC's cleanup releases finished lanes itself
 * the row waits for it ({@link ComputeDigestInput.releaseEligibleAfterMs}):
 * it names what cleanup left. */
export interface ReleaseEligibleRow {
  readonly jobId: string;
  readonly repo: string;
  /** The terminal state the close-out rule releases on. */
  readonly status: TerminalJobStatus;
  readonly branch: string | null;
}

/** A lane whose accepted MATERIAL amendments have not been delivered
 * (owner rules 2 and 4, 2026-10-08): the candidate is outdated and review
 * is fenced until a delivery carries the required revision. ONE
 * continuation directive is owed — the service attaches every pending
 * amendment's canonical text to it and stamps the revision, so the
 * directive itself only needs to ask for the implementation. Offered only
 * while no writer owns the lane (no live directive, no unresolved re-brief,
 * no open attempt, no in-flight verification); retires when a delivery
 * carries the revision. */
export interface RevisionContinuationRow {
  readonly jobId: string;
  readonly repo: string;
  readonly requiredRevision: number;
  readonly deliveredRevision: number;
  /** The material amendment versions the continuation will carry. */
  readonly pendingVersions: readonly number[];
}

/** A CORRECTIVE delivery (the first carrying a new work revision) that
 * still owes a passing verification on its exact head before review may
 * arm (owner decision 2026-10-09, option A). Silas schedules that
 * verification through the capture helper pinned to `head`; a failure
 * surfaces as the ordinary verificationFailures row. Offered only while no
 * writer owns the lane and no verification is in flight; retires on a
 * passing run on the head (or once a review round admitted it). */
export interface VerificationOwedRow {
  readonly jobId: string;
  readonly repo: string;
  readonly revision: number;
  /** The delivered head to verify (null: the delivery could not resolve
   * it — verify the lane's current head). */
  readonly head: string | null;
}

/** A job whose NEWEST delivery is history — a completion recorded without
 * proving a current candidate — while an obligation remains: an unpaid
 * corrective verification, or a pending contract revision (#361). No other
 * row can name a candidate for it (review stays fenced, and the verification
 * and continuation rows need a current delivery), so this is its follow-up
 * surface: inspect the lane's current head and get a proven current
 * delivery. It never restores review eligibility (owner decision 2026-10-16). */
export interface CurrentInspectionRow {
  readonly jobId: string;
  readonly repo: string;
  /** The unpaid corrective verification's revision, or null when none is owed. */
  readonly verificationRevision: number | null;
  /** The pending contract revision, or null when none is pending. */
  readonly requiredRevision: number | null;
  /** The newest (historical) delivery's ledger seq: a later historical
   * delivery is a new inspection, with its own request id. */
  readonly historicalDeliverySeq: number;
}

export interface SilasOpsDigest {
  readonly computedAt: string;
  readonly trigger: string;
  readonly deliveredWithoutPr: readonly DeliveredWithoutPrRow[];
  readonly prWithoutReview: readonly PrWithoutReviewRow[];
  readonly verdictsAwaitingDirective: readonly VerdictAwaitingDirectiveRow[];
  readonly stalledWorking: readonly StalledWorkingRow[];
  readonly minionErrors: readonly MinionErrorRow[];
  readonly verificationFailures: readonly VerificationFailureRow[];
  readonly verificationWaits: readonly VerificationWaitingRow[];
  readonly providerRecoveryPending: readonly ProviderRecoveryPendingRow[];
  readonly conflictingPrs: readonly ConflictingPrRow[];
  readonly releaseEligible: readonly ReleaseEligibleRow[];
  readonly revisionContinuations: readonly RevisionContinuationRow[];
  readonly verificationsOwed: readonly VerificationOwedRow[];
  readonly currentInspections: readonly CurrentInspectionRow[];
}

/** Count of actionable rows (an empty digest never wakes, issue #243). */
export function digestActionCount(digest: SilasOpsDigest): number {
  return (
    digest.deliveredWithoutPr.length +
    digest.prWithoutReview.length +
    digest.verdictsAwaitingDirective.length +
    digest.stalledWorking.length +
    digest.minionErrors.length +
    digest.verificationFailures.length +
    digest.verificationWaits.length +
    digest.providerRecoveryPending.length +
    digest.conflictingPrs.length +
    digest.releaseEligible.length +
    digest.revisionContinuations.length +
    digest.verificationsOwed.length +
    digest.currentInspections.length
  );
}

// ------------------------------------------------------------------
// Wake gate: digest fingerprint and delta (issue #217)
// ------------------------------------------------------------------

/** The digest's row categories, canonical order. */
const DIGEST_ROW_CATEGORIES = [
  'deliveredWithoutPr',
  'prWithoutReview',
  'verdictsAwaitingDirective',
  'stalledWorking',
  'minionErrors',
  'verificationFailures',
  'verificationWaits',
  'providerRecoveryPending',
  'conflictingPrs',
  'releaseEligible',
  'revisionContinuations',
  'verificationsOwed',
  'currentInspections',
] as const;

export type DigestRowCategory = (typeof DIGEST_ROW_CATEGORIES)[number];

/** One row of any category (the delta's row payloads). */
export type DigestRow =
  | DeliveredWithoutPrRow
  | PrWithoutReviewRow
  | VerdictAwaitingDirectiveRow
  | StalledWorkingRow
  | MinionErrorRow
  | VerificationFailureRow
  | VerificationWaitingRow
  | ProviderRecoveryPendingRow
  | ConflictingPrRow
  | ReleaseEligibleRow
  | RevisionContinuationRow
  | VerificationOwedRow
  | CurrentInspectionRow;

/**
 * Decision-relevant projection of a digest row (issue #217): identity and
 * actionable fields only. Volatile fields — timestamps, ages, session and
 * lane paths — are dropped so an identical operational state fingerprints
 * identically no matter when it was computed. Pure per-category picks,
 * never a generic key sweep: a new row field is a DELIBERATE decision
 * about whether it wakes Silas.
 */
export function digestRowProjection(category: DigestRowCategory, row: DigestRow): Record<string, unknown> {
  switch (category) {
    case 'deliveredWithoutPr': {
      const r = row as DeliveredWithoutPrRow;
      return { jobId: r.jobId, repo: r.repo, branch: r.branch, abortedRounds: r.abortedRounds };
    }
    case 'prWithoutReview': {
      const r = row as PrWithoutReviewRow;
      return {
        jobId: r.jobId,
        repo: r.repo,
        prUrl: r.prUrl,
        priorRounds: r.priorRounds,
        ...(r.cleanAbort !== undefined ? { cleanAbort: r.cleanAbort } : {}),
      };
    }
    case 'verdictsAwaitingDirective': {
      const r = row as VerdictAwaitingDirectiveRow;
      return {
        jobId: r.jobId,
        repo: r.repo,
        roundId: r.roundId,
        roundSeq: r.roundSeq,
        verdict: r.verdict,
        blockerCount: r.blockerCount,
        // The loud note (e.g. "consolidated report unreadable") is
        // decision-relevant evidence: a note appearing or changing on an
        // otherwise identical row must wake Silas (review r1).
        blockersNote: r.blockersNote,
        recurringBlockers: r.recurringBlockers
          .map((b) => ({ fingerprint: b.fingerprint, advice: b.advice, consecutiveRounds: b.consecutiveRounds }))
          .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
      };
    }
    case 'stalledWorking': {
      const r = row as StalledWorkingRow;
      return { jobId: r.jobId, repo: r.repo, minionId: r.minionId, minionState: r.minionState };
    }
    case 'minionErrors': {
      const r = row as MinionErrorRow;
      return { jobId: r.jobId, repo: r.repo, error: r.error };
    }
    case 'verificationFailures': {
      const r = row as VerificationFailureRow;
      return { jobId: r.jobId, repo: r.repo, scope: r.scope, runId: r.runId, head: r.head, detail: r.detail };
    }
    case 'verificationWaits': {
      const r = row as VerificationWaitingRow;
      return { jobId: r.jobId, repo: r.repo, scope: r.scope, requestId: r.requestId, head: r.head };
    }
    case 'providerRecoveryPending': {
      const r = row as ProviderRecoveryPendingRow;
      return { waitId: r.waitId, jobId: r.jobId, slotId: r.slotId, route: r.route };
    }
    case 'conflictingPrs': {
      // Every field (#215): firstSeenAt is part of the row's identity — a
      // NEW clean→dirty transition starts a fresh conflict stretch.
      const r = row as ConflictingPrRow;
      return {
        jobId: r.jobId,
        repo: r.repo,
        branch: r.branch,
        prNumber: r.prNumber,
        prUrl: r.prUrl,
        headSha: r.headSha,
        firstSeenAt: r.firstSeenAt,
      };
    }
    case 'releaseEligible': {
      // Identity + the terminal state the rule releases on (#117). Lane
      // paths stay out: volatile, and the release surface re-derives them.
      const r = row as ReleaseEligibleRow;
      return { jobId: r.jobId, repo: r.repo, status: r.status, branch: r.branch };
    }
    case 'revisionContinuations': {
      // Every field: a newer material amendment (or a partial delivery)
      // changes what the one continuation must carry.
      const r = row as RevisionContinuationRow;
      return {
        jobId: r.jobId,
        repo: r.repo,
        requiredRevision: r.requiredRevision,
        deliveredRevision: r.deliveredRevision,
        pendingVersions: [...r.pendingVersions],
      };
    }
    case 'verificationsOwed': {
      const r = row as VerificationOwedRow;
      return { jobId: r.jobId, repo: r.repo, revision: r.revision, head: r.head };
    }
    case 'currentInspections': {
      const r = row as CurrentInspectionRow;
      return { jobId: r.jobId, repo: r.repo, verificationRevision: r.verificationRevision, requiredRevision: r.requiredRevision, historicalDeliverySeq: r.historicalDeliverySeq };
    }
  }
}

/** Stable identity of a row within its category: two digests carry the
 * "same" row when this key matches — content differences are then
 * reported as `changed`, not as a remove+add pair. */
export function digestRowKey(category: DigestRowCategory, row: DigestRow): string {
  switch (category) {
    case 'deliveredWithoutPr':
      return (row as DeliveredWithoutPrRow).jobId;
    case 'prWithoutReview':
      return `${(row as PrWithoutReviewRow).jobId} ${(row as PrWithoutReviewRow).prUrl}`;
    case 'verdictsAwaitingDirective':
      return `${(row as VerdictAwaitingDirectiveRow).jobId} ${(row as VerdictAwaitingDirectiveRow).roundId}`;
    case 'stalledWorking':
      return `${(row as StalledWorkingRow).jobId} ${(row as StalledWorkingRow).minionId ?? 'none'}`;
    case 'minionErrors':
      return `${(row as MinionErrorRow).jobId} ${(row as MinionErrorRow).error}`;
    case 'verificationFailures':
      return `${(row as VerificationFailureRow).jobId} ${(row as VerificationFailureRow).scope ?? ''} ${(row as VerificationFailureRow).runId ?? ''}`;
    case 'verificationWaits':
      return `${(row as VerificationWaitingRow).jobId} ${(row as VerificationWaitingRow).scope ?? ''} ${(row as VerificationWaitingRow).requestId ?? ''}`;
    case 'providerRecoveryPending':
      return (row as ProviderRecoveryPendingRow).waitId;
    case 'conflictingPrs':
      return `${(row as ConflictingPrRow).jobId} ${(row as ConflictingPrRow).prUrl ?? ''} ${(row as ConflictingPrRow).branch ?? ''}`;
    case 'releaseEligible':
      return (row as ReleaseEligibleRow).jobId;
    case 'revisionContinuations':
      return (row as RevisionContinuationRow).jobId;
    case 'verificationsOwed':
      return `${(row as VerificationOwedRow).jobId} ${(row as VerificationOwedRow).head ?? ''}`;
    case 'currentInspections':
      return (row as CurrentInspectionRow).jobId;
  }
}

function digestRowsOf(digest: SilasOpsDigest, category: DigestRowCategory): readonly DigestRow[] {
  return digest[category] as readonly DigestRow[];
}

/** The sha256 of the digest's decision-relevant content: rows by
 * category, each projected to identity+actionable fields and sorted, so
 * an unchanged operational state is byte-stable regardless of when it
 * was computed or which volatile field moved (issue #217). A threshold
 * crossing manifests as a row change — rows APPEAR when a lane crosses
 * stall/timeout/recovery thresholds — so the fingerprint covers due
 * thresholds by construction. */
export function digestFingerprint(digest: SilasOpsDigest): string {
  const byCategory: Record<string, string[]> = {};
  for (const category of DIGEST_ROW_CATEGORIES) {
    byCategory[category] = digestRowsOf(digest, category)
      .map((row) => JSON.stringify(digestRowProjection(category, row)))
      .sort();
  }
  return createHash('sha256').update(JSON.stringify(byCategory), 'utf8').digest('hex');
}

/** One delta entry: a full row for added/changed, the identity key for
 * resolved (the row no longer exists to carry). */
export interface DigestDeltaEntry {
  readonly category: DigestRowCategory;
  readonly key: string;
  readonly row?: DigestRow;
}

/** Rows added, changed and resolved between two digests, keyed by
 * category + identity (issue #217): the delta a wake prompt carries
 * instead of the full digest. */
export interface DigestDelta {
  readonly added: readonly DigestDeltaEntry[];
  readonly changed: readonly DigestDeltaEntry[];
  readonly resolved: readonly DigestDeltaEntry[];
}

export function digestDelta(previous: SilasOpsDigest, current: SilasOpsDigest): DigestDelta {
  const added: DigestDeltaEntry[] = [];
  const changed: DigestDeltaEntry[] = [];
  const resolved: DigestDeltaEntry[] = [];
  for (const category of DIGEST_ROW_CATEGORIES) {
    const before = new Map(
      digestRowsOf(previous, category).map(
        (row) => [digestRowKey(category, row), JSON.stringify(digestRowProjection(category, row))] as const,
      ),
    );
    const after = new Map(
      digestRowsOf(current, category).map(
        (row) => [digestRowKey(category, row), { row, projection: JSON.stringify(digestRowProjection(category, row)) }] as const,
      ),
    );
    for (const [key, { row, projection }] of after) {
      const prior = before.get(key);
      if (prior === undefined) added.push({ category, key, row });
      else if (prior !== projection) changed.push({ category, key, row });
    }
    for (const [key] of before) {
      if (!after.has(key)) resolved.push({ category, key });
    }
  }
  return { added, changed, resolved };
}

/** The static operating brief (issue #217): authority orders, ops surface,
 * verification capture helper, skills pack, recurrence policy and provider
 * recovery — every section that does not change between wakes. Injected
 * once per session so it stays stable and cacheable; the wake itself
 * carries only the trigger and the digest (delta) it exists to deliver. */
export function silasBriefSections(input: {
  skills: readonly SkillModule[];
  ops: { readonly baseUrl: string; readonly configPath: string };
}): string[] {
  return [
    'You are the operations layer. Work inside your authority: dispatch,',
    'track, close. Never write product code. Two merges: a worker',
    'integrating main into its own task branch is ordinary execution you',
    'coordinate; every final PR merge belongs to the owner, in every',
    'repository — this one included (GC\'s service, never an agent, merges',
    'a low-risk one (documentation, tests or text people read that Perkins confirmed), or one Perkins passed where the owner chose that, by itself) — presented only after required final',
    'CI and the exact-final-head Perkins gate: development-review READY,',
    'fallback PASS, an old-head verdict and a clean textual merge are not',
    'that clearance. Preserve before remove;',
    'escalate novel failures to the chief with pointers, not prose.',
    'Never act on the Gru chat session itself.',
    '',
    '## Ops surface',
    '',
    `The service API is at ${input.ops.baseUrl}. Authenticate EVERY call with`,
    `the pairing token stored in ${input.ops.configPath} (the [auth] token).`,
    'Read it WITHOUT echoing it, for example:',
    '',
    '  TOKEN=$(sed -n \'s/^token = "\\(.*\\)"/\\1/p\' ' + input.ops.configPath + ')',
    '  curl -sf -X POST ' + input.ops.baseUrl + '/api/dispatch/pr \\',
    '    -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \\',
    '    -d \'{"job_id":"...","url":"...","by":"silas"}\'',
    '',
    'A 401 means re-read the token. A 4xx carries a detail message — fix the',
    'request, never retry blind. Pass "by":"silas" so the ledger records the',
    'action as yours.',
    '',
    '## Verification capture helper',
    '',
    'Every verification submission uses the shipped helper (never a',
    'hand-rolled background watcher). It opens a unique exclusive sink',
    'BEFORE the POST, streams every NDJSON frame to EOF, and writes a',
    'receipt binding run id, head/dirty state, exit/outcome and output',
    'length/hash. A lost connection is `unknown`, reconciled by request',
    'identity — never replayed blind:',
    '',
    `  node ${CAPTURE_HELPER_PATH} run --job <job> --scope <scope> \\`,
    `    --sink <data-dir>/captures/<job>-<scope>-<head>.ndjson \\`,
    `    --request-id <stable-id> --expected-head <head-to-verify> \\`,
    `    --url ${input.ops.baseUrl} --config ${input.ops.configPath}`,
    '',
    '## Operating skills',
    '',
    ...input.skills.flatMap((skill) => [`### skill: ${skill.name}`, '', skill.body, '']),
    '## Recurrence policy (the ladder — no hard round cap)',
    '',
    'While blockers evolve, the loop continues: fix rounds re-enter review',
    'without limit. A changes-requested verdict awaiting follow-through gets',
    'at least the first fix directive per blocker; when the SAME canonical',
    'blocker (same fingerprint) recurs across consecutive verdict rounds,',
    'follow the advice named per blocker: directive → re-brief a fresh',
    'minion → escalate. Escalation always beats an endless loop.',
    '',
    '## Provider recovery (guarded continuation claims)',
    '',
    'Digest rows under providerRecoveryPending name lanes whose provider',
    'limit recovered — the sensor already verified fresh completed producer',
    'evidence on the exact route. Claim ONE continuation per wait through',
    'the ops surface (POST /api/silas/provider-recovery/claim with',
    '{"wait_id":"...","by":"silas"}); the service rechecks approval,',
    'incident currency, blockers, actor cessation, and lane state, then',
    'resumes the interrupted session. Fan out to further waits only after',
    'the first continuation shows actual model progress. Provider-wall',
    'stops are machine attention (action-required): Gru decides and',
    'dispositions them; never ack or dispose them on the owner’s behalf.',
  ];
}

/** Sha256 of the rendered operating brief (issue #217): the wake prompt
 * re-injects the brief only when this hash, the session handle, or a
 * compaction boundary says the session may no longer hold it. */
export function silasBriefHash(input: {
  skills: readonly SkillModule[];
  ops: { readonly baseUrl: string; readonly configPath: string };
}): string {
  return createHash('sha256').update(silasBriefSections(input).join('\n'), 'utf8').digest('hex');
}

/** Job lane record as the digest needs it (registry worktree shape).
 * Issue #161: 'child' lanes share the job scope but are never selected as
 * the job's own lane. */
interface DigestLane {
  readonly kind: 'job' | 'review' | 'child';
  readonly status: 'active' | 'paused' | 'swept';
  readonly path: string;
  readonly branch: string | null;
}

export interface WorktreeListPort {
  listWorktrees(scope?: { jobId?: string }): readonly DigestLane[];
}

export interface ComputeDigestInput {
  readonly ledger: DigestLedger;
  readonly worktrees?: WorktreeListPort;
  readonly blockersForRound: BlockersForRound;
  readonly config: Pick<SilasConfig, 'stallThresholdMs' | 'directiveAt' | 'rebriefAt' | 'escalateAt'>;
  readonly trigger: string;
  readonly now?: () => number;
  /** The supervisor's live per-agent views. A supervision-stopped worker is
   * waiting on a human re-arm with a recorded cause — the board renders it
   * as waiting, so the digest must not call the same lane stalled. */
  readonly supervisionFor?: (agentId: string) => AgentSupervisionView | null;
  /** Issue #224 same-blocker shadow candidate observer (shadow only —
   * the digest NEVER waits on or reads the observer's outcome; the ask,
   * its dedupe and its error isolation belong to the caller). Invoked
   * once per same-file/same-category pair whose fingerprints differ,
   * bounded by SAME_BLOCKER_PAIR_CAP per job. */
  readonly onSameBlockerPair?: (jobId: string, pair: SameBlockerPair) => void;
  /** GC's cleanup gets the first go at a finished job's lane: set, the
   * `releaseEligible` row offers one only once the job has been finished
   * longer than this many ms (main.ts: `[worktrees] reclaim_mode =
   * "automatic"`). Unset, at once. A job whose finish time cannot be read is
   * offered at once either way. */
  readonly releaseEligibleAfterMs?: number;
}

/** Whether a finished job's lane is still cleanup's: the bound is set and the
 * job finished no longer ago than it. A finish time that cannot be read is
 * nobody's wait: Silas sees the lane. */
function stillCleanupsTurn(ledger: DigestLedger, job: JobSummary, boundMs: number | undefined, now: number): boolean {
  if (boundMs === undefined) return false;
  const since = jobTerminalSince(ledger, job);
  return since !== null && now - since <= boundMs;
}

/** The head sha a delivery event recorded (`job.delivered.payload.sha`) —
 * the follow-up signal's freshness witness; null when absent. */
export function deliveredTargetSha(event: EventRecord): string | null {
  const payload = event.payload;
  if (typeof payload !== 'object' || payload === null) return null;
  const sha = (payload as { sha?: unknown }).sha;
  return typeof sha === 'string' && sha !== '' ? sha : null;
}

/**
 * The re-review freshness predicate: a re-review is warranted only when the
 * newest delivery PROVES the lane moved past the round's reviewed target.
 * Never compare `events.seq` with `rounds.seq` — those are different domains
 * (global event AUTOINCREMENT vs per-job round ordinal) and the comparison is
 * effectively always true, so an unchanged head would manufacture phantom
 * rounds. No recorded head, or the same head the round already reviewed →
 * no round.
 */
export function followUpChangedTarget(
  delivered: EventRecord,
  round: Pick<RoundRecord, 'targetRef'>,
): boolean {
  const sha = deliveredTargetSha(delivered);
  const target = round.targetRef;
  return sha !== null && target !== null && target !== '' && sha !== target;
}

/** The phase a fallback lifecycle event recorded (payload.phase). */
function fallbackPhaseOf(event: EventRecord): unknown {
  return typeof event.payload === 'object' && event.payload !== null
    ? (event.payload as { phase?: unknown }).phase
    : undefined;
}

/**
 * The review-request receipts the digest can read: the silas trigger that
 * asked for a wave, and the bmad-review fallback gate's own lifecycle
 * event. The fallback route creates no round, so the review-overdue row
 * must retire on these — otherwise it re-fires every sweep and Silas
 * re-triggers a gate that already owns the lane. An `unavailable` phase is
 * the exception: the gate never engaged, nothing reviewed the state, and
 * the row must stay eligible for a later repair.
 */
function latestReviewRequest(ledger: DigestLedger, jobId: string): EventRecord | null {
  const candidates: EventRecord[] = [];
  const trigger = ledger.latestJobEvent(jobId, 'silas.review-triggered');
  if (trigger !== null) candidates.push(trigger);
  const fallback = ledger.latestJobEvent(jobId, 'job.fallback-review');
  // A superseded gate's terminal record (owner rule 3) is not a request.
  const supersededGate = fallback !== null && typeof fallback.payload === 'object' && fallback.payload !== null &&
    (fallback.payload as { superseded?: unknown }).superseded === true;
  if (fallback !== null && fallbackPhaseOf(fallback) !== 'unavailable' && !supersededGate) candidates.push(fallback);
  return candidates.sort((a, b) => b.seq - a.seq)[0] ?? null;
}

/** True when the newest round was superseded (owner rule 3): whatever head
 * it reviewed, it never reached a verdict on the current contract, so the
 * current delivery owes a fresh review — whether a correction re-delivered
 * (any SHA) or the correction was retracted and the old delivery stands.
 * The revision and verification fences gate the offer until it is due. */
function supersededBefore(ledger: DigestLedger, round: RoundRecord, _delivered: EventRecord): boolean {
  if (round.status !== 'aborted') return false;
  return ledger.latestRoundEvent(round.id, 'round.superseded') !== null;
}

/** True when the delivery carries a work revision the round never froze
 * (owner rule 2): even a posted verdict — READY included — judged an older
 * contract, so the corrected delivery owes a fresh review on any SHA. */
function revisionNewerThanRound(ledger: DigestLedger, round: RoundRecord, delivered: EventRecord): boolean {
  const revision = typeof delivered.payload === 'object' && delivered.payload !== null
    ? (delivered.payload as { work_revision?: unknown }).work_revision : undefined;
  if (typeof revision !== 'number' || revision <= 0) return false;
  const frozen = ledger.latestRoundEvent(round.id, 'round.review-inputs-frozen');
  const acceptance = typeof frozen?.payload === 'object' && frozen.payload !== null
    ? (frozen.payload as { acceptance?: { version?: unknown } | null }).acceptance : undefined;
  const version = acceptance?.version;
  return typeof version === 'number' && revision > version;
}

/** Fallback-gate lifecycle phases that answer nothing: the gate never
 * started (`unavailable`), gave up (`blocked`) or was interrupted
 * (`aborted`). A clean-abort re-arm stays eligible after these. */
const FALLBACK_FAILED_PHASES: ReadonlySet<string> = new Set(['unavailable', 'blocked', 'aborted']);

/** Handoff lifecycle kinds that prove a queued review intent never armed a
 * review. `job.review-handoff-started` is the authoritative success;
 * queued/claimed/requeued states are still pending. */
const HANDOFF_UNARMED_KINDS: ReadonlySet<string> = new Set([
  'job.review-handoff-failed',
  'job.review-handoff-held',
  'job.review-handoff-skipped',
  // Owner rule 3: an approved material change withdrew the queued request.
  'job.review-handoff-withdrawn',
]);

/** The job's latest handoff lifecycle event (null when none was recorded). */
function latestHandoffEvent(ledger: DigestLedger, jobId: string): EventRecord | null {
  const kinds = [
    'job.review-handoff-started',
    'job.review-handoff-failed',
    'job.review-handoff-held',
    'job.review-handoff-skipped',
    'job.review-handoff-withdrawn',
    'job.review-handoff-requeued',
  ];
  return kinds
    .map((kind) => ledger.latestJobEvent(jobId, kind))
    .filter((event): event is EventRecord => event !== null)
    .sort((a, b) => b.seq - a.seq)[0] ?? null;
}

/** A Silas trigger answers only if it actually owns a review state: a
 * queued-route trigger is answered by its handoff, so a handoff that ended
 * without arming a round (failed/held/skipped) AFTER this trigger answers
 * nothing. An older handoff outcome belongs to a previous request. */
function triggerAnswers(ledger: DigestLedger, jobId: string, trigger: EventRecord): boolean {
  const route = typeof trigger.payload === 'object' && trigger.payload !== null
    ? (trigger.payload as { route?: unknown }).route : undefined;
  if (route !== 'queued') return true;
  const handoff = latestHandoffEvent(ledger, jobId);
  if (handoff === null || handoff.seq < trigger.seq) return true;
  return !HANDOFF_UNARMED_KINDS.has(handoff.kind);
}

/** The latest review request that genuinely answers the target's current
 * state: an accepted Silas trigger (any route the server admitted), or a
 * fallback-gate event while the gate is live or passed. A terminal fallback
 * failure newer than the winner negates it — a failed attempt keeps the
 * clean-abort row eligible (g4). A 409 deferral is a different event kind
 * and never counts. */
function latestAnsweringReviewRequest(ledger: DigestLedger, jobId: string): EventRecord | null {
  const trigger = ledger.latestJobEvent(jobId, 'silas.review-triggered');
  const fallback = ledger.latestJobEvent(jobId, 'job.fallback-review');
  const phase = fallback === null ? undefined : fallbackPhaseOf(fallback);
  const fallbackFailed = fallback !== null && typeof phase === 'string' && FALLBACK_FAILED_PHASES.has(phase);
  const candidates: EventRecord[] = [];
  if (trigger !== null && triggerAnswers(ledger, jobId, trigger)) candidates.push(trigger);
  if (fallback !== null && !fallbackFailed) candidates.push(fallback);
  const winner = candidates.sort((a, b) => b.seq - a.seq)[0] ?? null;
  if (fallbackFailed && fallback !== null && (winner === null || fallback.seq > winner.seq)) return null;
  return winner;
}

/** Verification event kinds whose latest event per scope the reduction
 * needs (retirement is a separate identity query). */
const VERIFICATION_SCOPE_KINDS: readonly string[] = ['verification.completed', 'verification.lock-timeout'];

/** A fresh PRODUCER submission at an exact (scope, head), by identity
 * query. Only `verification.requested` counts: `verification.attached`
 * and `verification.started` join a pre-existing attempt and are not a
 * new submission that answers a debt. A missing scope/head falls back to
 * any new producer request. */
function verificationResubmitted(
  ledger: DigestLedger,
  jobId: string,
  scope: string | null,
  head: string | null,
  sinceSeq: number,
): boolean {
  // No recorded scope means no correlated identity: an unrelated scoped
  // request must NEVER retire this debt (it stays until a completion in
  // its own recorded scope, if any).
  if (scope === null) return false;
  const values: { readonly key: string; readonly value: string }[] = [{ key: 'scope', value: scope }];
  if (head !== null) values.push({ key: 'head', value: head });
  return ledger.hasJobEventWithPayloadValues(jobId, ['verification.requested'], values, sinceSeq);
}

function payloadRecord(event: EventRecord): Record<string, unknown> {
  return typeof event.payload === 'object' && event.payload !== null
    ? (event.payload as Record<string, unknown>)
    : {};
}

function payloadString(event: EventRecord, key: string): string | null {
  const value = payloadRecord(event)[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

function payloadNumber(event: EventRecord, key: string): number | null {
  const value = payloadRecord(event)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function payloadFlag(event: EventRecord, key: string, expected: boolean): boolean {
  return payloadRecord(event)[key] === expected;
}

/** The oldest CONSECUTIVE `github.branch-state` cursor that observed
 * `headSha` dirty (newest-first walk stops at the first different
 * observation). A dirty→dirty head move writes a new cursor without a
 * new `github.pr-conflict` transition, so the transition timestamp can
 * belong to the previous head; the cursor history is the honest
 * first-seen evidence for the head itself. */
function firstDirtyCursorForHead(ledger: DigestLedger, jobId: string, headSha: string): string | null {
  let firstSeen: string | null = null;
  for (const event of ledger.listJobEventsByKinds(jobId, [BRANCH_STATE_EVENT], { limit: 100 })) {
    if (payloadString(event, 'sha') === headSha && payloadRecord(event)['mergeable_state'] === 'dirty') {
      firstSeen = event.ts;
    } else {
      break;
    }
  }
  return firstSeen;
}

/** A one-line honest reason a verification failed (never a fabricated
 * exit status): a timeout or signal outranks an exit code, and a recorded
 * spawn/runner error outranks a misleading zero exit. */
function verificationFailureDetail(event: EventRecord): string {
  const payload = payloadRecord(event);
  if (payload['timed_out'] === true) return 'timed out';
  const signal = payload['signal'];
  if (typeof signal === 'string' && signal !== '') return `signal ${signal}`;
  const error = payload['error'];
  if (typeof error === 'string' && error !== '') return error.slice(0, 200);
  const exitCode = payload['exit_code'];
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) return `exit ${exitCode}`;
  return 'failed with no exit status';
}

/** The job's current phase-opening evidence. */
interface CurrentPhaseStart {
  /** Newest phase-opening event (the `working` hop or an explicit repair
   * start); null when the ledger carries no phase-opening event. */
  readonly event: EventRecord | null;
  /** Event-sequence watermark of the newest phase-opening evidence. */
  readonly seq: number;
  /** Newest explicit repair start that need not flip status — a directive
   * ADMISSION (`silas.directive-sent`, not the mere acceptance intent) or a
   * claimed provider continuation; 0 when none. */
  readonly repairStartSeq: number;
}

/** The newest explicit start of the job's CURRENT work phase that the digest
 * can read: the attempt start review admission uses (`openAttemptStartSeq` —
 * the latest `working` hop, never a `delivered → in-review` flip), plus the
 * explicit repair starts that never flip status — a directive turn admitted
 * for dispatch (`silas.directive-sent`; an acceptance intent that never
 * admitted work is not a phase) and a claimed provider continuation
 * (`provider.recovery-claimed`). An older `job.delivered` at or before this
 * watermark is history from a previous phase, not proof that the current
 * phase delivered (issue #162). */
function currentPhaseStart(ledger: DigestLedger, jobId: string): CurrentPhaseStart {
  const statusHopSeq = openAttemptStartSeq(ledger, jobId);
  const statusEvent = ledger.latestJobEvent(jobId, 'job.status');
  let seq = statusHopSeq;
  // The latest status event is not always the attempt start: a refused
  // review's admission flip and restore sit after it (#271). Then the
  // start event itself — with its ORIGINAL timestamp, never the restore's —
  // is looked up in the job history.
  let event: EventRecord | null = statusEvent !== null && statusEvent.seq === statusHopSeq
    ? statusEvent
    : statusHopSeq > 0 && statusHopSeq < Number.MAX_SAFE_INTEGER
      ? jobStatusEventAtSeq(ledger, jobId, statusHopSeq)
      : null;
  let repairStartSeq = 0;
  for (const kind of ['silas.directive-sent', 'provider.recovery-claimed']) {
    const repair = ledger.latestJobEvent(jobId, kind);
    if (repair !== null && repair.seq > repairStartSeq) repairStartSeq = repair.seq;
    if (repair !== null && repair.seq > seq) {
      seq = repair.seq;
      event = repair;
    }
  }
  return { event, seq, repairStartSeq };
}

/** True while a verification owns the lane. Identity-scoped at the ledger
 * (one run's settlement never resolves another run) and window-free: a busy
 * activity tail can never hide an unsettled run. An unsettled
 * request/start keeps the fence until the scheduler records a terminal
 * event — ownership the digest cannot read fails closed rather than
 * guessing a queue's cessation from age. */
function verificationInFlight(ledger: DigestLedger, jobId: string): boolean {
  return ledger.hasUnsettledVerificationRun(jobId);
}

/** True while a child worker on the job has not ended (#161 (6)): its
 * parent may be idle only because it waits for the child, and the child's
 * end wakes it. The lane is owned, not stalled. */
function childWorkerRunning(ledger: DigestLedger, jobId: string): boolean {
  return ledger.listChildWorkers({ jobId }).some((child) => child.resultState === null);
}

/** What a job whose newest delivery is history still owes (#361), or null:
 * null when it has no delivery, when its newest delivery is a proven
 * candidate (the ordinary rows own it), or when nothing remains owed. */
function currentInspectionOwed(
  ledger: DigestLedger,
  job: Parameters<typeof pendingWorkRevision>[1],
): Pick<CurrentInspectionRow, 'verificationRevision' | 'requiredRevision' | 'historicalDeliverySeq'> | null {
  const newest = ledger.latestJobEvent(job.id, 'job.delivered');
  if (newest === null) return null;
  const candidate = ledger.latestCandidateDelivery(job.id);
  if (candidate !== null && candidate.seq >= newest.seq) return null;
  const debt = ledger.correctiveVerificationDebt(job.id);
  const revision = pendingWorkRevision(ledger, job);
  if (debt === null && revision === null) return null;
  return { verificationRevision: debt?.revision ?? null, requiredRevision: revision?.required ?? null, historicalDeliverySeq: newest.seq };
}

/** The one review-eligible status predicate, shared by candidate intake and
 * the publish-boundary recheck: only a live lane (`working`, `delivered`,
 * `in-review`) owes a review offer. A lane that slid to `blocked`/`parked`
 * — or terminal — is not offered, at intake or at publish (gh-187). */
function reviewEligibleStatus(status: JobStatus): boolean {
  return status === 'working' || status === 'delivered' || status === 'in-review';
}

/** The newest effective activity stamp for one worker: the ledger stamp or
 * the supervisor's own event clock, whichever is newer, falling back to the
 * registration time when neither is known (NaN only when all are absent). */
function effectiveWorkerStamp(input: ComputeDigestInput, agent: AgentRecord): number {
  const ledgerMs = agent.lastActivity === null ? Number.NaN : Date.parse(agent.lastActivity);
  const supervisionIso = input.supervisionFor?.(agent.id)?.lastEventAt ?? null;
  const supervisionMs = supervisionIso === null ? Number.NaN : Date.parse(supervisionIso);
  const known = Number.isFinite(supervisionMs) && (!Number.isFinite(ledgerMs) || supervisionMs > ledgerMs)
    ? supervisionMs
    : ledgerMs;
  return Number.isFinite(known) ? known : Date.parse(agent.createdAt);
}

/** Final publish-boundary recheck for a proposed stalled row: the lane may
 * have delivered, gone terminal, opened a new phase, or gained an owner
 * while a later job's blocker history was awaited. Recomputes the cheap
 * ownership facts only; a stale offer is retracted, never published (no
 * duplicate writers). The silence comparison uses the row's COMPUTE-TIME
 * floor, never a floor reconstructed from a later clock reading. */
function stallStillEligible(
  input: ComputeDigestInput,
  row: StalledWorkingRow,
  phaseSeqAtCompute: number,
  silenceFloorAtCompute: number,
  jobSeqAtCompute: number,
): boolean {
  const ledger = input.ledger;
  const jobId = row.jobId;
  const job = ledger.getJob(jobId);
  if (job === null || (job.status !== 'working' && job.status !== 'in-review')) return false;
  // Any event landing during the await (a delivery, a request, an agent
  // state change) makes the computed offer stale; the next sweep re-derives.
  if ((ledger.listJobEvents(jobId, { limit: 1 })[0]?.seq ?? 0) !== jobSeqAtCompute) return false;
  const phaseStart = currentPhaseStart(ledger, jobId);
  if (phaseStart.seq !== phaseSeqAtCompute) return false;
  const delivered = ledger.latestCandidateDelivery(jobId);
  if (delivered !== null && delivered.seq > phaseStart.seq) return false;
  if (ledger.listPendingRebriefs({ jobId }).length > 0) return false;
  if (ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).length > 0) return false;
  // A retirement's continuation hold fences exactly like a live request:
  // no woken offer may duplicate work behind a closed control decision.
  if (ledger.hasOpenDirectiveRecoveryHold(jobId)) return false;
  if (verificationInFlight(ledger, jobId)) return false;
  if (childWorkerRunning(ledger, jobId)) return false;
  const review = latestAnsweringReviewRequest(ledger, jobId);
  if (review !== null && review.seq > phaseStart.seq) return false;
  // Worker revalidation across the WHOLE current set: a stop arriving while
  // the await was open moves the lane to the separately handled
  // waiting/re-arm state; a worker that became live, active, or open-turn
  // makes it owned again.
  const minions = ledger.listAgents().filter((agent) => agent.jobId === jobId && agent.role === 'minion');
  for (const agent of minions) {
    const view = input.supervisionFor?.(agent.id) ?? null;
    if (view === null || (view.state !== 'stopped' && view.breakerOpen !== true)) continue;
    const stopIso = view.stoppedAt ?? null;
    const stopMs = stopIso === null ? effectiveWorkerStamp(input, agent) : Date.parse(stopIso);
    if (!Number.isFinite(stopMs) || stopMs > silenceFloorAtCompute) return false;
  }
  const live = minions.filter((agent) => {
    if (agent.state === 'disposed') return false;
    const view = input.supervisionFor?.(agent.id) ?? null;
    return view === null || (view.state !== 'stopped' && view.breakerOpen !== true);
  });
  for (const agent of live) {
    const view = input.supervisionFor?.(agent.id) ?? null;
    if (view !== null && (view.openTurn || view.openControl === true || view.openToolCalls > 0)) return false;
    const effective = effectiveWorkerStamp(input, agent);
    if (Number.isFinite(effective) && effective > silenceFloorAtCompute) return false;
  }
  if (row.minionId === null) {
    // A no-record offer is answered by any live worker appearing.
    if (live.length > 0) return false;
  } else if (!minions.some((agent) => agent.id === row.minionId)) {
    return false; // the named worker record vanished entirely
  } else if (live.length > 0 && !live.some((agent) => agent.id === row.minionId)) {
    // A different live worker now owns the lane; the named worker's own
    // silence no longer decides.
    return false;
  }
  return true;

}

/**
 * The compact digest of actionable ops states, computed from the ledger
 * alone (the ledger is the record; no runtime or filesystem probing beyond
 * the consolidated-report port):
 *
 * 1. deliveredWithoutPr — job delivered (completion turn settled) but no
 *    PR registered and no review round yet: find and register the PR.
 * 2. prWithoutReview — PR registered and the newest delivery proves the
 *    lane moved past the newest round's reviewed target (or no round exists
 *    yet): request the wave. This is both the first review and the
 *    re-review after a fix round — a delivery on the SAME head the round
 *    already reviewed warrants no new round. A review already REQUESTED
 *    for the current state retires the row: the bmad-review fallback route
 *    creates no round, and without its request event the row would re-fire
 *    every sweep and re-trigger a gate that owns its own fix loop. An
 *    UNRESOLVED re-brief request (durable pending markers) suppresses every
 *    review row for the target: the lane's open re-brief work must not be
 *    offered for review on an older delivery, and only genuine marker
 *    settlement (finalize/recovery) releases it.
 * 3. verdictsAwaitingDirective — the newest round recorded NEEDS CHANGES
 *    and no silas follow-through has landed since that verdict: deliver the
 *    first fix directive per blocker, then the ladder's rung (directive →
 *    re-brief → escalate) for recurrences.
 * 4. stalledWorking — job working while its CURRENT phase (the latest
 *    `working` hop or explicit repair start, never an older delivery) has
 *    not delivered and its minion has shown no activity past the stall
 *    threshold: assess the lane. Accepted operations that still own the
 *    lane — an unresolved re-brief, a live directive request, an in-flight
 *    verification, an answering review — fence the row.
 *
 * plus minionErrors — a minion turn that failed more recently than any
 * delivery — so an error wake always carries its context; the
 * verification follow-through rows (issue #163) — a failed completed run
 * awaiting a repair decision and a queue wait that timed out awaiting
 * reconsideration — so completion/dependency transitions reach the sweep
 * without a fresh owner message; the conflictingPrs rows (issue
 * #215) — a live PR-owing lane whose open head is dirty against its
 * base, Silas's mechanical conflict-integration work, suppressed while an accepted
 * operation owns the lane and never a Gru wake; and the releaseEligible
 * rows (issue #117, g21) — a terminal job still holding its own lane,
 * the sweep-ack rule's digest surface, fenced while non-terminal child
 * workers make the release refuse (issue #161), and held back while GC's
 * cleanup has its turn at the lane ({@link ComputeDigestInput.releaseEligibleAfterMs}).
 */
export async function computeSilasDigest(input: ComputeDigestInput): Promise<SilasOpsDigest> {
  const now = input.now ?? Date.now;
  // Digest-wide same-blocker budget (issue #224 review): the cap bounds
  // asks across the WHOLE digest, not per job, so one sweep with many
  // overlapping lanes can never enqueue more than SAME_BLOCKER_PAIR_CAP
  // provider asks.
  let sameBlockerBudget = SAME_BLOCKER_PAIR_CAP;
  const digest: {
    computedAt: string;
    trigger: string;
    deliveredWithoutPr: DeliveredWithoutPrRow[];
    prWithoutReview: PrWithoutReviewRow[];
    verdictsAwaitingDirective: VerdictAwaitingDirectiveRow[];
    stalledWorking: StalledWorkingRow[];
    minionErrors: MinionErrorRow[];
    verificationFailures: VerificationFailureRow[];
    verificationWaits: VerificationWaitingRow[];
    providerRecoveryPending: ProviderRecoveryPendingRow[];
    conflictingPrs: ConflictingPrRow[];
    releaseEligible: ReleaseEligibleRow[];
    revisionContinuations: RevisionContinuationRow[];
    verificationsOwed: VerificationOwedRow[];
    currentInspections: CurrentInspectionRow[];
  } = {
    computedAt: new Date(now()).toISOString(),
    trigger: input.trigger,
    deliveredWithoutPr: [],
    prWithoutReview: [],
    verdictsAwaitingDirective: [],
    stalledWorking: [],
    minionErrors: [],
    verificationFailures: [],
    verificationWaits: [],
    providerRecoveryPending: [],
    conflictingPrs: [],
    releaseEligible: [],
    revisionContinuations: [],
    verificationsOwed: [],
    currentInspections: [],
  };
  // One unresolved re-brief request fences the target: a marker exists while
  // a re-brief worker runs (or a restart-recovered request waits for boot
  // reconciliation), and clears only when the request genuinely settles.
  // The review-eligibility rows below never offer such a target on an OLDER
  // delivery — the worker may push a new head at any moment.
  const pendingRebriefJobIds = new Set(input.ledger.listPendingRebriefs().map((marker) => marker.jobId));
  // Phase identity per job, for the publish-boundary rechecks: a phase that
  // opened during a later job's blocker-history await invalidates any row
  // computed against the previous phase.
  const phaseSeqByJob = new Map<string, number>();
  // Per-job newest event sequence at compute time: any event landing during
  // a later job's blocker-history await (delivery, request, agent state)
  // makes the computed rows stale, so the publish boundary retracts them.
  const jobSeqAtComputeByJob = new Map<string, number>();
  // Each proposed stalled row's COMPUTE-TIME silence floor, so the publish
  // recheck compares activity against the immutable floor rather than a
  // floor reconstructed from a later clock reading.
  const stallSilenceFloorByJob = new Map<string, number>();
  for (const job of input.ledger.listJobs()) {
    // (5) releaseEligible (issue #117, g21 — the sweep-ack rule): a
    // TERMINAL job still holding its own kind=job lane is swept-only work
    // that must surface in the digest. The child-worker fence mirrors the
    // release endpoint's own durable-record refusal (issue #161): a lane
    // with a non-terminal child is never offered, so the row can always be
    // acted on. Terminal jobs reach no other row — this replaces the skip.
    if (isJobTerminal(job.status)) {
      const lane = (input.worktrees?.listWorktrees({ jobId: job.id }) ?? []).find(
        (candidate) => candidate.kind === 'job' && candidate.status !== 'swept',
      );
      if (
        lane !== undefined &&
        !stillCleanupsTurn(input.ledger, job, input.releaseEligibleAfterMs, now()) &&
        input.ledger.listChildWorkers({ jobId: job.id }).every((child) => child.resultState !== null)
      ) {
        digest.releaseEligible.push({ jobId: job.id, repo: job.repo, status: job.status, branch: lane.branch ?? null });
      }
      continue;
    }
    const rounds = [...input.ledger.listRounds(job.id)].sort((a, b) => b.seq - a.seq);
    const newestRound = rounds[0] ?? null;
    const delivered = input.ledger.latestCandidateDelivery(job.id);
    const minionError = input.ledger.latestJobEvent(job.id, 'job.minion-error');
    // A request retires only the state it answered: it must postdate the
    // latest delivery, so a later unreviewed delivery re-arms the row.
    const reviewRequest = latestReviewRequest(input.ledger, job.id);
    // A review superseded by an approved change (owner rule 3) answered
    // nothing: the request that started it no longer retires the row — a
    // retracted correction must re-offer the standing delivery.
    const supersededSeq = input.ledger.listJobEventsByKinds(job.id, ['round.superseded', 'job.review-superseded'], { limit: 1 })[0]?.seq ?? 0;
    const reviewAlreadyRequested =
      reviewRequest !== null && (delivered === null || reviewRequest.seq > delivered.seq) && reviewRequest.seq > supersededSeq;
    const abortProof = newestRound?.status === 'aborted'
      ? input.ledger.latestRoundEvent(newestRound.id, 'round.perkins-incomplete') : null;
    const abortReason = abortProof !== null && abortProof.roundId === newestRound?.id && typeof abortProof.payload === 'object' && abortProof.payload !== null
      ? (abortProof.payload as { reason?: unknown }).reason : null;
    // The clean-abort row retires on the state it was answered by: an armed
    // Perkins round (the consuming source-round receipt) OR any other
    // accepted review request on the target. A 409 deferral and a terminal
    // fallback failure answer nothing and keep the row eligible (g4).
    const answeringRequest = latestAnsweringReviewRequest(input.ledger, job.id);
    const cleanAbort = newestRound !== null && delivered !== null &&
      newestRound.status === 'aborted' &&
      // A superseded round reviewed an obsolete candidate (owner rule 3),
      // even when a restart interrupted its supersession: never re-armed.
      input.ledger.latestRoundEvent(newestRound.id, 'round.superseded') === null &&
      (abortReason === 'service_restart' || abortReason === 'service_restart_missing_review_lane') &&
      deliveredTargetSha(delivered) !== null && deliveredTargetSha(delivered) === newestRound.targetRef &&
      // A durable publication attempt without a conclusive outcome may
      // describe an unreported provider write: never re-arm a publication
      // on the same head until it is reconciled (recovery does; this guard
      // only fails closed).
      pendingPublicationAttempt(input.ledger, newestRound.id) === null &&
      !(answeringRequest !== null && answeringRequest.seq > (abortProof?.seq ?? 0));

    // The CURRENT phase's opening evidence: the shared attempt start plus
    // explicit repair starts (issue #162). A `job.delivered` at/before this
    // watermark is history; only a newer delivery proves the current phase
    // delivered. Computed for EVERY non-terminal status because an explicit
    // repair start (a claimed provider continuation) can arrive while the
    // status still reads `delivered` — the old head must not remain
    // review-ready. Rows (1) and (2) use the same fact, so a reopened
    // repair is never offered a PR/review step for the old head.
    const phaseStart = currentPhaseStart(input.ledger, job.id);
    const phaseStartSeq = phaseStart.seq;
    const repairStartSeq = phaseStart.repairStartSeq;
    phaseSeqByJob.set(job.id, phaseStartSeq);
    jobSeqAtComputeByJob.set(job.id, input.ledger.listJobEvents(job.id, { limit: 1 })[0]?.seq ?? 0);
    const currentPhaseDelivered = delivered !== null && delivered.seq > phaseStartSeq;
    // Accepted or unresolved operations fence the PR/review offers too: a
    // live directive may already be prompting a minion (admission not yet
    // recorded), an in-flight verification owns the checkout, and an
    // unresolved re-brief owns the lane.
    const rebriefPending = pendingRebriefJobIds.has(job.id);
    const liveDirectiveOwns = input.ledger
      .listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
      input.ledger.hasOpenDirectiveRecoveryHold(job.id);
    const reviewPending = reviewEligibleStatus(job.status);
    // Owner rules 2/4: an accepted material amendment the newest delivery
    // did not carry makes the candidate outdated. Review is fenced (the
    // shared busy predicate refuses it), so no review row is offered; the
    // lane owes ONE continuation instead — offered only while no writer
    // owns the lane.
    const revision = pendingWorkRevision(input.ledger, job);
    if (revision !== null && reviewPending && !rebriefPending && !liveDirectiveOwns &&
        currentPhaseDelivered && !verificationInFlight(input.ledger, job.id)) {
      digest.revisionContinuations.push({
        jobId: job.id,
        repo: job.repo,
        requiredRevision: revision.required,
        deliveredRevision: revision.delivered,
        pendingVersions: input.ledger.listJobAmendments(job.id)
          .filter((amendment) => amendment.effect === 'material' &&
            amendment.version > revision.delivered && amendment.version <= revision.required)
          .map((amendment) => amendment.version),
      });
    }
    // Option A (owner, 2026-10-09): a corrective delivery is reviewed only
    // on a verified head. While that verification is owed, the PR/review
    // offers are withheld and the verification itself is the owed action.
    const verificationDebt = revision === null ? input.ledger.correctiveVerificationDebt(job.id) : null;
    if (verificationDebt !== null && reviewPending && !rebriefPending && !liveDirectiveOwns &&
        currentPhaseDelivered && !verificationInFlight(input.ledger, job.id)) {
      digest.verificationsOwed.push({ jobId: job.id, repo: job.repo, revision: verificationDebt.revision, head: verificationDebt.head });
    }
    // (#361) A live lane whose newest delivery is history, with no delivery
    // in its current phase, owes a CURRENT inspection: the continuation and
    // verification rows above need a current delivery, so none can name its
    // candidate (with one, they own the job and this row stays away). Review
    // stays fenced; offered only while no writer owns the lane and no
    // verification runs.
    const inspection = reviewPending && !currentPhaseDelivered && !rebriefPending && !liveDirectiveOwns &&
      !verificationInFlight(input.ledger, job.id) ? currentInspectionOwed(input.ledger, job) : null;
    if (inspection !== null) digest.currentInspections.push({ jobId: job.id, repo: job.repo, ...inspection });

    // (1) Delivered, no PR yet. A job whose every round aborted unlinked
    // (a restart, an INCOMPLETE lead) still owes its PR registration: no
    // other row offers it, and the clean-abort re-arm needs the link (#488).
    // Only PR-owing lanes (deliverable
    // null/'pr', E19) belong here: a delivered review/artifact/
    // investigation job completes at its handback, so flagging it as
    // PR-overdue would manufacture ops work and false missing-PR alarms.
    // A pending material correction (owner rule 2) withholds the PR/review
    // offer for the outdated candidate until the corrective delivery.
    if (delivered !== null && currentPhaseDelivered && reviewPending && !rebriefPending && !liveDirectiveOwns &&
        revision === null && verificationDebt === null && job.prUrl === null &&
        rounds.every((round) => round.status === 'aborted') &&
        (job.deliverable === null || job.deliverable === 'pr')) {
      const lane = (input.worktrees?.listWorktrees({ jobId: job.id }) ?? []).find((candidate) => candidate.kind === 'job');
      // ATTRIBUTION, not routing: this pick names the implementer whose
      // session a human should open for the delivery — most recently
      // ACTIVE wins (deliberate, distinct from the newest-SPAWN rule that
      // governs directive/re-brief routing). The pool itself is still
      // implementer-only (review-only sessions and children never appear).
      const minion = [...input.ledger.listImplementerMinions(job.id)]
        .sort((a: AgentRecord, b: AgentRecord) => (b.lastActivity ?? b.createdAt).localeCompare(a.lastActivity ?? a.createdAt))[0];
      digest.deliveredWithoutPr.push({
        jobId: job.id,
        repo: job.repo,
        branch: lane?.branch ?? null,
        lanePath: lane?.path ?? null,
        minionSessionFile: minion?.sessionFile ?? null,
        deliveredAt: delivered.ts,
        abortedRounds: rounds.length,
      });
    }

    // (2) PR registered, review overdue (first or re-review). Any status
    // that owes a review counts: `working` (a PR linked row-side),
    // `delivered` (settled before the PR landed) and `in-review` (the
    // register-PR hop lands there). Blocked/parked/terminal lanes do not.
    // An unresolved re-brief fences every row: the open re-brief turn is the
    // lane's target-owned work, so an OLDER delivery is never offered for
    // first review, re-review or clean-abort rearm.
    // #427 PR 1b: an onboarding heist's head is offered for review only once
    // its onboarding proof passed. The PR itself is never withheld (row 1
    // above): the proof runs only once the job has a PR.
    if (currentPhaseDelivered && !liveDirectiveOwns && job.prUrl !== null && reviewPending && !rebriefPending &&
        revision === null && verificationDebt === null && input.ledger.onboardingProofDebt(job.id) === null) {
      if (cleanAbort && newestRound !== null) {
        digest.prWithoutReview.push({ jobId: job.id, repo: job.repo, prUrl: job.prUrl,
          priorRounds: rounds.length, cleanAbort: { roundId: newestRound.id, ruleId: 'clean-abort-service-restart' } });
      } else if (newestRound === null && !reviewAlreadyRequested) {
        digest.prWithoutReview.push({ jobId: job.id, repo: job.repo, prUrl: job.prUrl, priorRounds: 0 });
      } else if (
        newestRound !== null &&
        delivered !== null &&
        // A superseded round reviewed an obsolete contract (owner rule 3):
        // the delivery after it owes a fresh review even on the same SHA
        // (a correction needing no code change, or an unresolved head).
        (followUpChangedTarget(delivered, newestRound) || supersededBefore(input.ledger, newestRound, delivered) ||
          revisionNewerThanRound(input.ledger, newestRound, delivered)) &&
        !reviewAlreadyRequested
      ) {
        digest.prWithoutReview.push({
          jobId: job.id,
          repo: job.repo,
          prUrl: job.prUrl,
          priorRounds: rounds.length,
        });
      }
    }

    // (3) NEEDS CHANGES verdict awaiting follow-through.
    if (
      newestRound !== null &&
      newestRound.verdict === 'changes-requested' &&
      newestRound.status === 'verdict-posted' &&
      job.status === 'in-review'
    ) {
      const verdictEvent = input.ledger.latestJobEvent(job.id, 'round.verdict');
      // Kinds-scoped read: unrelated job traffic must not age a landed rung
      // marker out of a fixed newest-N window, or an already-handled verdict
      // would be offered again (issue #216, AC4).
      const handled = input.ledger.listJobEventsByKinds(job.id, [
        'silas.directive-sent',
        'silas.rebrief',
        'silas.escalated',
      ]);
      // Only hand the verdict over when no silas rung has landed after it —
      // a directive whose turn is still running must not re-fire per sweep.
      const alreadyHandled = handled.some((event) => verdictEvent === null || event.seq > verdictEvent.seq);
      if (!alreadyHandled) {
        const verdictRounds = rounds.filter((round) => round.verdict === 'changes-requested');
        const blockerHistory: (readonly RoundBlocker[])[] = [];
        let blockersNote: string | null = null;
        for (const round of verdictRounds) {
          const result = await input.blockersForRound(round.id);
          blockerHistory.push(result.blockers);
          if (result.note !== null && round.id === newestRound.id) blockersNote = result.note;
        }
        // verdictRounds preserves the newest-first order of `rounds`, so the
        // first history entry IS the verdict awaiting follow-through.
        const latest = blockerHistory[0] ?? [];
        const latestKeys = roundBlockerKeys(latest);
        const seen = new Map<string, DigestRecurringBlocker>();
        latest.forEach((blocker, index) => {
          const fingerprint = latestKeys[index];
          if (fingerprint === undefined || seen.has(fingerprint)) return;
          const consecutiveRounds = consecutiveRecurrence(fingerprint, blockerHistory);
          // Explicit digest row shape: severity/detail stay OUT of the
          // Silas prompt even though the blocker facts carry them for the
          // #224 same-blocker ask below; evidence keeps its pre-existing
          // digest presence (tie-break provenance) unchanged.
          seen.set(fingerprint, {
            category: blocker.category,
            title: blocker.title,
            location: blocker.location,
            ...(blocker.evidence !== undefined ? { evidence: blocker.evidence } : {}),
            ...(blocker.recommendedFix !== undefined ? { recommendedFix: blocker.recommendedFix } : {}),
            fingerprint,
            consecutiveRounds,
            advice: adviseFollowThrough(consecutiveRounds, input.config),
          });
        });
        // Same-blocker identity shadow candidates (issue #224): the
        // observer is fire-and-forget — this must never await, throw, or
        // otherwise reach the digest. Pairs consume the digest-wide
        // budget before the observer is invoked.
        if (input.onSameBlockerPair !== undefined && sameBlockerBudget > 0) {
          const pairs = sameBlockerPairs(latest, blockerHistory.slice(1), sameBlockerBudget);
          sameBlockerBudget -= pairs.length;
          for (const pair of pairs) {
            try {
              input.onSameBlockerPair(job.id, pair);
            } catch (error) {
              // An observer that throws synchronously is a caller bug;
              // the digest is already computed, so log and move on.
              console.error('silas same-blocker observer failed', String(error));
            }
          }
        }
        digest.verdictsAwaitingDirective.push({
          jobId: job.id,
          repo: job.repo,
          roundId: newestRound.id,
          roundSeq: newestRound.seq,
          verdict: newestRound.verdict,
          blockerCount: latest.length,
          blockersNote,
          recurringBlockers: [...seen.values()],
        });
      }
    }

    // (4) Stalled lane: the CURRENT phase has not delivered and its worker
    // has gone quiet. The current-phase comparison is the shared attempt
    // start (issue #162): a truthful older delivery never proves the current
    // repair phase delivered. Accepted operations that own the lane keep
    // their fences — an unresolved re-brief request, a live directive
    // request (`dispatching` = admission unknown, `admitted` = turn in
    // flight; both reconcile, never duplicate), an in-flight verification,
    // or a review genuinely answering the current phase (the clean-abort
    // re-arm included). Ownership the digest cannot read fails closed: no
    // competing continuation is offered for a phase another operation may
    // still be driving.
    // An open attempt can live under `in-review` too: a PR link flips a
    // still-working attempt before its delivery settles, and `laneIsBusy`
    // keeps refusing review for exactly that shape — the stall channel must
    // still assess it. A SETTLED in-review (delivered) is review-owned.
    const stallEligible = job.status === 'working' || (job.status === 'in-review' && !currentPhaseDelivered);
    const stallOperationOwns = !stallEligible ||
      rebriefPending ||
      liveDirectiveOwns ||
      verificationInFlight(input.ledger, job.id) ||
      childWorkerRunning(input.ledger, job.id) ||
      (answeringRequest !== null && answeringRequest.seq > phaseStartSeq);
    if (stallEligible && !currentPhaseDelivered && !stallOperationOwns) {
      // Implementer-only pool (Gru ruling 2026-09-29 + #161 union): the
      // ledger pick excludes review-only sessions AND tracked children.
      const boundMinions = input.ledger.listImplementerMinions(job.id);
      // The SAME attribution the board renders (stoppedWorkersByJob): a
      // bound minion is live unless its supervision view says stopped or
      // breaker-open, and a disposed unsupervised record is not a worker.
      // A stop marks the lane only when no live worker exists or the
      // newest live worker's stamp is KNOWN and strictly older; an
      // unknown live stamp (a fresh worker registered before its first
      // activity) favors the live worker. A waiting lane's silence is a
      // human re-arm — this STALL channel never wakes it (the distinct
      // minion-error channel below keeps its genuine-failure wakes).
      const viewOf = (agent: (typeof boundMinions)[number]): AgentSupervisionView | null =>
        input.supervisionFor?.(agent.id) ?? null;
      const stopExempt = (agent: (typeof boundMinions)[number]): boolean => {
        const supervision = viewOf(agent);
        return supervision !== null && (supervision.state === 'stopped' || supervision.breakerOpen === true);
      };
      // Issue #171 parity: the silence clock is the newest of the ledger
      // stamp and the supervisor's own event clock — a long turn whose row
      // was not rewritten still has fresh supervision evidence.
      const stampOf = (agent: (typeof boundMinions)[number]): number => {
        const ledgerMs = agent.lastActivity === null ? Number.NaN : Date.parse(agent.lastActivity);
        const supervision = viewOf(agent)?.lastEventAt ?? null;
        const supervisionMs = supervision === null ? Number.NaN : Date.parse(supervision);
        if (Number.isFinite(supervisionMs) && (!Number.isFinite(ledgerMs) || supervisionMs > ledgerMs)) {
          return supervisionMs;
        }
        return ledgerMs;
      };
      // Positive live ownership: an open turn, control phase or tool call is
      // live work (the board's derivedStatus treats it as streaming), never
      // a lost worker — the stall channel must never duplicate it.
      const hasOpenWork = (agent: (typeof boundMinions)[number]): boolean => {
        const supervision = viewOf(agent);
        return supervision !== null &&
          (supervision.openTurn || supervision.openControl === true || supervision.openToolCalls > 0);
      };
      // A REPAIR phase's own opening is the grace floor: a worker stamp
      // from before the reopen must not make the fresh phase look silent.
      // An initial phase keeps its worker's own registration/activity as
      // the floor (there is no reopen to bound against).
      const repairPhase = repairStartSeq > 0 || (delivered !== null && delivered.seq <= phaseStartSeq);
      const phaseStartMs = repairPhase && phaseStart?.event !== null && phaseStart?.event !== undefined
        ? Date.parse(phaseStart.event.ts)
        : Number.NaN;
      const boundedClock = (agentMs: number): number => {
        if (!Number.isFinite(phaseStartMs)) return agentMs;
        if (!Number.isFinite(agentMs)) return phaseStartMs;
        return Math.max(agentMs, phaseStartMs);
      };
      // Stop recency follows the recorded stop time when the supervisor
      // view provides it, else the last frame (code review 2026-10-04).
      const stopStampOf = (agent: (typeof boundMinions)[number]): number => {
        const iso = viewOf(agent)?.stoppedAt ?? null;
        if (iso !== null) {
          const at = Date.parse(iso);
          if (Number.isFinite(at)) return at;
        }
        return stampOf(agent);
      };
      const live = boundMinions.filter((agent) => {
        if (stopExempt(agent)) return false;
        // A disposed record is not a live worker, supervised or not (A2).
        return agent.state !== 'disposed';
      });
      const openWork = live.some(hasOpenWork);
      const newestKnown = (stamps: readonly number[]): number | null =>
        stamps.filter(Number.isFinite).reduce<number | null>((best, at) => (best === null || at > best ? at : best), null);
      const hasStop = boundMinions.some(stopExempt);
      const stopAt = newestKnown(boundMinions.filter(stopExempt).map(stopStampOf));
      const liveAt = newestKnown(live.map(stampOf));
      // A live worker whose activity is still unknown favors live: the
      // stop never marks the lane (the re-dispatch window), exactly like
      // the board's stoppedWorkersByJob (code review 2026-10-04).
      const hasUnknownLive = live.some((agent) => !Number.isFinite(stampOf(agent)));
      const waiting =
        hasStop &&
        !hasUnknownLive &&
        (live.length === 0 || (stopAt !== null && liveAt !== null && stopAt > liveAt));
      // A repair phase whose worker record is missing (never registered, or
      // lost) is surfaced after its own grace. An initial dispatch with no
      // record stays fail-closed: its startup is owned by the dispatch
      // turn, which blocks the lane with error evidence if it fails — a
      // crashed dispatch is restart recovery, a separate concern (issue
      // #162); its accepted startup must never be called lost work.
      if (!waiting && !openWork) {
        const pool = live.length > 0 ? live : boundMinions.filter((agent) => !stopExempt(agent));
        // The selection and the silence clock use the same supervision-aware
        // stamp as the attribution above (issue #171 parity), falling back
        // to the row's creation when no stamp is known.
        const clockOf = (agent: (typeof boundMinions)[number]): number => {
          const stamped = stampOf(agent);
          return boundedClock(Number.isFinite(stamped) ? stamped : Date.parse(agent.createdAt));
        };
        const minion = pool.sort((a, b) => clockOf(b) - clockOf(a))[0];
        if (minion !== undefined) {
          const lastMs = clockOf(minion);
          if (Number.isFinite(lastMs) && now() - lastMs > input.config.stallThresholdMs) {
            stallSilenceFloorByJob.set(job.id, lastMs);
            digest.stalledWorking.push({
              jobId: job.id,
              repo: job.repo,
              minionId: minion.id,
              minionState: minion.state,
              lastActivity: minion.lastActivity,
              idleMs: now() - lastMs,
            });
          }
        } else if (boundMinions.length === 0 && phaseStart.event !== null && repairPhase) {
          // A REPAIR phase whose worker record is missing (never registered,
          // or lost) is surfaced after its own grace. An initial dispatch
          // with no record stays fail-closed: its startup is owned by the
          // dispatch turn (which blocks the lane on failure), and a crashed
          // dispatch is restart recovery — a separate concern (issue #162).
          const startedMs = Date.parse(phaseStart.event.ts);
          if (Number.isFinite(startedMs) && now() - startedMs > input.config.stallThresholdMs) {
            stallSilenceFloorByJob.set(job.id, startedMs);
            digest.stalledWorking.push({
              jobId: job.id,
              repo: job.repo,
              minionId: null,
              minionState: null,
              lastActivity: null,
              idleMs: now() - startedMs,
            });
          }
        }
      }
    }

    // Context: a minion error more recent than any delivery.
    if (minionError !== null && (delivered === null || minionError.seq > delivered.seq)) {
      digest.minionErrors.push({
        jobId: job.id,
        repo: job.repo,
        error: String((minionError.payload as { error?: unknown })?.error ?? 'unknown error').slice(0, 300),
        at: minionError.ts,
      });
    }

    // (5)+(6) Verification follow-through (issue #163): reduce the job's
    // verification traffic PER SCOPE (latest event per kind+scope, no
    // newest-N window) so an unrelated scope's PASS can never hide a failed
    // scope, every timed-out scope stays visible, and a same-scope retry
    // retires only its own row. Repair rungs are read kind-scoped and a
    // rung retires only the exact failure it names. Terminal lanes are
    // skipped by the loop's terminal guard above.
    const verificationCompleted = input.ledger.latestJobEvent(job.id, 'verification.completed');
    const verificationTimeout = input.ledger.latestJobEvent(job.id, 'verification.lock-timeout');
    if (verificationCompleted !== null || verificationTimeout !== null) {
      const scopedEvents = input.ledger.latestJobEventsByPayloadScope(job.id, VERIFICATION_SCOPE_KINDS);
      const scopeOf = (event: EventRecord): string => payloadString(event, 'scope') ?? '(unknown-scope)';
      const latestCompleted = new Map<string, EventRecord>();
      const latestTimeout = new Map<string, EventRecord>();
      for (const event of scopedEvents) {
        const scope = scopeOf(event);
        if (event.kind === 'verification.completed') {
          // #717: a run whose lane moved while it ran proves no commit — it
          // starts no repair and clears no earlier failure; the run before it
          // decides. Old records without the field read as before.
          if (payloadFlag(event, 'lane_moved', true)) continue;
          if (!latestCompleted.has(scope)) latestCompleted.set(scope, event);
        } else if (!latestTimeout.has(scope)) {
          latestTimeout.set(scope, event);
        }
      }
      // Exact identity retirement: a repair rung retires only the failure
      // whose canonical fingerprint it carries, found by an identity query
      // (no newest-N window can age a landed disposition out of view).
      for (const completed of latestCompleted.values()) {
        if (payloadFlag(completed, 'ok', true)) continue;
        const runId = payloadString(completed, 'run_id');
        const scopeLabel = payloadString(completed, 'scope');
        const head = payloadString(completed, 'sha');
        const fingerprints: string[] = [];
        if (scopeLabel !== null) {
          fingerprints.push(
            runId === null ? `verification-failure:${scopeLabel}` : `verification-failure:${scopeLabel}@${runId}`,
          );
        }
        const repaired = fingerprints.some((fingerprint) =>
          input.ledger.hasJobEventWithPayloadValues(
            job.id,
            ['silas.directive-sent'],
            [{ key: 'blocker_fingerprint', value: fingerprint }],
            completed.seq,
          ),
        );
        // A NEW submission at the FAILED (scope, head) retires the row (a
        // still-failing retry re-arms it with the newer result); another
        // scope or head does not answer this failure.
        const retryInFlight = verificationResubmitted(input.ledger, job.id, scopeLabel, head, completed.seq);
        if (repaired || retryInFlight) continue;
        digest.verificationFailures.push({
          jobId: job.id,
          repo: job.repo,
          scope: scopeLabel,
          runId,
          head,
          at: completed.ts,
          detail: verificationFailureDetail(completed),
        });
      }
      for (const [scopeKey, timeout] of latestTimeout) {
        const head = payloadString(timeout, 'head');
        const scopeLabel = payloadString(timeout, 'scope');
        // A fresh PRODUCER submission at the PINNED (scope, head)
        // supersedes the wait; a completion answers it only for the pinned
        // attempt. Another scope or head is a different operation and does
        // not retire this reconsideration. An attachment or a pre-existing
        // attempt starting is NOT a resubmission.
        const resubmitted = verificationResubmitted(input.ledger, job.id, scopeLabel, head, timeout.seq);
        const completedSameHead =
          head === null || scopeLabel === null
            ? (latestCompleted.get(scopeKey)?.seq ?? -1) > timeout.seq
            : input.ledger.hasJobEventWithPayloadValues(
                job.id,
                ['verification.completed'],
                [
                  { key: 'scope', value: scopeLabel },
                  { key: 'sha', value: head },
                ],
                timeout.seq,
                true,
              );
        if (resubmitted || completedSameHead) continue;
        digest.verificationWaits.push({
          jobId: job.id,
          repo: job.repo,
          scope: payloadString(timeout, 'scope'),
          requestId: payloadString(timeout, 'request_id'),
          head,
          waitMs: payloadNumber(timeout, 'wait_ms'),
          at: timeout.ts,
        });
      }
    }

    // (7) Conflicting PR head (issue #215): a mechanical dirty state is
    // Silas's digest work, never a Gru wake. Derived from the job's
    // registered provider's latest evidence on live PR-owing lanes only;
    // suppressed while an unresolved re-brief, a live directive request
    // or an in-flight verification owns the lane (uncertain ownership
    // fails closed to no row). No new wake event exists for this —
    // `github.pr-conflict` deliberately stays out of SILAS_WAKE_EVENTS:
    // the row rides the periodic sweep like every other digest row (with
    // sweeps disabled it waits exactly as they do), and #217 will
    // change-gate that delivery.
    if (reviewPending && (job.deliverable === null || job.deliverable === 'pr') &&
        !rebriefPending && !liveDirectiveOwns && !verificationInFlight(input.ledger, job.id)) {
      // A lane registered to a GitLab MR link reads only GitLab evidence.
      // Every other link (GitHub, suffixed or not) and the legacy unlinked
      // lane keep the existing GitHub cursor.
      if (job.prUrl !== null && parseGitLabMrLink(job.prUrl) !== null) {
        const row = currentGitLabConflict({ ledger: input.ledger, worktrees: input.worktrees, jobId: job.id, now: now() });
        if (row !== null) digest.conflictingPrs.push(row);
      } else {
        const branchState = input.ledger.latestJobEvent(job.id, BRANCH_STATE_EVENT);
        const conflict = input.ledger.latestJobEvent(job.id, 'github.pr-conflict');
        if (branchState !== null) {
          const state = payloadRecord(branchState);
          const headSha = payloadString(branchState, 'sha');
          // Without a head identity there is no fingerprint to direct
          // against and no retirement — fail closed to no row.
          if (headSha !== null && state['pr_open'] === true && state['merged'] !== true && state['mergeable_state'] === 'dirty') {
            // Identity retirement, the verification-failure pattern: a
            // directive carrying `pr-conflict:<headSha>` after the conflict
            // retires exactly that head; a later dirty cursor at a new head
            // re-arms the row. A pre-#215 dirty stretch with no recorded
            // transition retires against the cursor itself.
            const directed = input.ledger.hasJobEventWithPayloadValues(
              job.id,
              ['silas.directive-sent'],
              [{ key: 'blocker_fingerprint', value: `pr-conflict:${headSha}` }],
              conflict !== null ? conflict.seq : branchState.seq,
            );
            if (!directed) {
              digest.conflictingPrs.push({
                jobId: job.id,
                repo: job.repo,
                branch: payloadString(branchState, 'branch'),
                prNumber: payloadNumber(branchState, 'pr_number'),
                prUrl: payloadString(branchState, 'pr_url'),
                headSha,
                firstSeenAt: firstDirtyCursorForHead(input.ledger, job.id, headSha) ?? branchState.ts,
              });
            }
          }
        }
      }
    }
  }
  // Provider-recovery lanes awaiting a guarded continuation claim: the
  // durable pending-delivery rows ARE the restart-safe handoff — every
  // sweep re-arms this row until each wait is claimed or retired, so a
  // lost wake can never strand recovered work.
  if (
    input.ledger.listProviderWaits !== undefined &&
    input.ledger.listPendingProviderRecoveries !== undefined
  ) {
    digest.providerRecoveryPending = [
      ...pendingRecoveryRows(input.ledger as Parameters<typeof pendingRecoveryRows>[0]),
    ];
  }
  // A prior job's blocker history may have awaited after another candidate
  // was already offered — or after the listJobs snapshot a not-yet-visited
  // candidate was read from went stale. Recheck every proposed review at
  // the final publish boundary — not only the jobs visited after an await.
  // No await follows.
  const phaseUnchanged = (jobId: string): boolean => {
    if (!phaseSeqByJob.has(jobId)) return false;
    const job = input.ledger.getJob(jobId);
    const current = job !== null && (job.status === 'working' || job.status === 'in-review')
      ? currentPhaseStart(input.ledger, jobId).seq
      : 0;
    return phaseSeqByJob.get(jobId) === current;
  };
  const jobSeqUnchanged = (jobId: string): boolean =>
    (input.ledger.listJobEvents(jobId, { limit: 1 })[0]?.seq ?? 0) === (jobSeqAtComputeByJob.get(jobId) ?? -1);
  const conflictFencesHold = (jobId: string): boolean => {
    if (!phaseSeqByJob.has(jobId)) return false;
    const job = input.ledger.getJob(jobId);
    // Phase identity WITHOUT the review-offer status gating: a delivered
    // lane's recorded phase is its working/repair start, and its dirty PR
    // is exactly as live as an in-review lane's — substituting zero here
    // would retract every delivered-lane row (issue #215 review). A phase
    // that opened during an await still retracts the offer.
    return job !== null && !isJobTerminal(job.status) &&
      currentPhaseStart(input.ledger, jobId).seq === phaseSeqByJob.get(jobId) &&
      jobSeqUnchanged(jobId) &&
      !verificationInFlight(input.ledger, jobId) &&
      input.ledger.listPendingRebriefs({ jobId }).length === 0 &&
      input.ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).length === 0 &&
      !input.ledger.hasOpenDirectiveRecoveryHold(jobId);
  };
  const reviewOfferFencesHold = (jobId: string): boolean => {
    const job = input.ledger.getJob(jobId);
    // The same review-eligible status predicate as candidate intake: the
    // intake row was computed from the listJobs snapshot, so a lane that
    // slid to blocked/parked (the predicate subsumes merged/done) while a
    // later job's blocker history awaited is not offered for review
    // (gh-187). The marker fence below is rechecked alongside it.
    return job !== null && reviewEligibleStatus(job.status) &&
      phaseUnchanged(jobId) &&
      jobSeqUnchanged(jobId) &&
      !verificationInFlight(input.ledger, jobId) &&
      // Owner rule 2: a material correction accepted during the compute
      // withdraws the PR/review offer for the outdated candidate; a
      // corrective delivery owing its verification (option A) likewise.
      pendingWorkRevision(input.ledger, job) === null &&
      input.ledger.correctiveVerificationDebt(jobId) === null &&
      input.ledger.listPendingRebriefs({ jobId }).length === 0 &&
      input.ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).length === 0 &&
      !input.ledger.hasOpenDirectiveRecoveryHold(jobId);
  };
  // Retirement closes control, never grants another turn. Every channel
  // that can wake a continuation must honor the hold, including old
  // verdict/verification debt and late provider evidence. Recheck after
  // all awaits; a hold can open after the candidate was computed.
  const continuationAllowed = (row: { readonly jobId: string }): boolean =>
    !input.ledger.hasOpenDirectiveRecoveryHold(row.jobId) &&
    (input.ledger.listDirectiveRecoveryHolds({ jobId: row.jobId }).length === 0 ||
      (jobSeqUnchanged(row.jobId) &&
       input.ledger.listPendingDirectives({ jobId: row.jobId, states: LIVE_DIRECTIVE_STATES }).length === 0 &&
       input.ledger.listPendingRebriefs({ jobId: row.jobId }).length === 0));
  // GH-302: only actionable repairs suppress corrective verification. Read
  // exact scope/run dispositions at this final, no-await boundary, once per
  // job and through every page. Other scopes are independent; the generic
  // subject/signal covering query deliberately has different semantics.
  const failureDecisions = new Map<string, Map<string, Pick<DecisionRecord, 'id' | 'decision' | 'recheckAt'>>>();
  const dispositionNow = now();
  const failureAttention = (failure: VerificationFailureRow): readonly VerificationFailureRow[] => {
    if (failure.scope === null || failure.runId === null || input.ledger.listDecisions === undefined) return [failure];
    let decisions = failureDecisions.get(failure.jobId);
    if (decisions === undefined) {
      decisions = new Map();
      const pageSize = 500;
      pages: for (let offset = 0;; offset += pageSize) {
        const page = input.ledger.listDecisions({ subject: `job:${failure.jobId}`, activeOnly: true, limit: pageSize, offset });
        for (const decision of page) {
          if (!decision.covers.includes('verification-failure')) continue;
          // A newer ANY-basis decision cannot authorize dismissal of an
          // older exact failure. Preserve that fence, never borrow it.
          if (decision.basisFingerprint === null) break pages;
          if (!decisions.has(decision.basisFingerprint)) decisions.set(decision.basisFingerprint, decision);
        }
        if (page.length < pageSize) break;
      }
      failureDecisions.set(failure.jobId, decisions);
    }
    const decision = decisions.get(`verification-failure:${failure.scope}@${failure.runId}`);
    if (decision?.decision !== 'dismissed') return [failure];
    if (decision.recheckAt === null) return [];
    const recheck = Date.parse(decision.recheckAt);
    if (!Number.isFinite(recheck)) {
      // Corrupt dismissal evidence fails closed for THIS repair, loudly,
      // without stranding unrelated jobs by failing the whole digest.
      return [{ ...failure, detail: `${failure.detail}; decision "${decision.id}" has an unparseable recheck_at "${decision.recheckAt}" — correct or clear the decision before reusing its dismissal` }];
    }
    return recheck > dispositionNow ? [] : [failure];
  };
  const verificationFailures = digest.verificationFailures.filter(continuationAllowed).flatMap(failureAttention);
  // Issue #243 F-M1: an accepted directive or re-brief producer owns the
  // lane from its durable request until its completion receipt. While that
  // ownership is unresolved the recomputed verdict row is NOT actionable —
  // code already owns the work — so publishing it only buys a redundant
  // max-thinking model wake. This is the ledger's own writer-ownership test,
  // not the earlier recovery-hold history.
  const liveWriterOwns = (jobId: string): boolean =>
    input.ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
    input.ledger.listPendingRebriefs({ jobId }).length > 0;
  const minionErrors = digest.minionErrors.filter(continuationAllowed);
  const stalledWorking = digest.stalledWorking.filter((row) => {
    const phaseSeq = phaseSeqByJob.get(row.jobId);
    const silenceFloor = stallSilenceFloorByJob.get(row.jobId);
    const jobSeq = jobSeqAtComputeByJob.get(row.jobId);
    return phaseSeq !== undefined && silenceFloor !== undefined && jobSeq !== undefined &&
      stallStillEligible(input, row, phaseSeq, silenceFloor, jobSeq);
  });
  // The inspection yields only to a row that is itself published: a stall
  // retracted here while the inspection's own fences still hold (the worker
  // showed activity, no job event) must not hide it too. A job event during
  // the await retracts both — the next sweep re-derives the job.
  const inspectionYields = new Set([...stalledWorking, ...minionErrors, ...verificationFailures].map((row) => row.jobId));
  return {
    ...digest,
    // Issue #243 original-M2 carry-forward: the publish boundary must not
    // offer a verdict row while a verification owns the lane. The digest
    // computed the row before that verification settled in; without this
    // fence a verdict row leaks to LLM Silas (a model wake) even though
    // every autopilot verdict planner refuses it. Re-read at this final,
    // no-await boundary like the sibling fences.
    verdictsAwaitingDirective: digest.verdictsAwaitingDirective.filter(
      (row) => continuationAllowed(row) && !verificationInFlight(input.ledger, row.jobId) && !liveWriterOwns(row.jobId),
    ),
    verificationFailures,
    verificationWaits: digest.verificationWaits.filter(continuationAllowed),
    minionErrors,
    providerRecoveryPending: digest.providerRecoveryPending.filter((row) => {
      if (row.jobId === null) return true;
      if (!continuationAllowed({ jobId: row.jobId }) ||
          input.ledger.listPendingDirectives({ jobId: row.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
          input.ledger.listPendingRebriefs({ jobId: row.jobId }).length > 0) return false;
      const wait = input.ledger.getProviderWait(row.waitId);
      return wait !== null && input.ledger.providerWaitRetirementIdentity(wait) === 'current';
    }),
    deliveredWithoutPr: digest.deliveredWithoutPr.filter((row) => {
      if (!reviewOfferFencesHold(row.jobId)) return false;
      const job = input.ledger.getJob(row.jobId);
      return job !== null && job.prUrl === null;
    }),
    verificationsOwed: digest.verificationsOwed.filter((row) => {
      // An unresolved failure on this head owes a REPAIR, not another
      // verification of the same bytes. Exact attention dismissal never
      // clears the ledger's corrective verification debt or FAILED receipt.
      if (verificationFailures.some((failure) => failure.jobId === row.jobId && failure.head === row.head)) return false;
      if (!continuationAllowed(row) || !jobSeqUnchanged(row.jobId) || verificationInFlight(input.ledger, row.jobId) ||
          input.ledger.listPendingDirectives({ jobId: row.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
          input.ledger.listPendingRebriefs({ jobId: row.jobId }).length > 0) return false;
      return input.ledger.correctiveVerificationDebt(row.jobId) !== null;
    }),
    currentInspections: digest.currentInspections.filter((row) => {
      // A published stalled lane, minion error or failed verification owns
      // the job with its own action: no competing inspection directive.
      if (inspectionYields.has(row.jobId)) return false;
      if (!continuationAllowed(row) || !jobSeqUnchanged(row.jobId) || verificationInFlight(input.ledger, row.jobId) ||
          input.ledger.listPendingDirectives({ jobId: row.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
          input.ledger.listPendingRebriefs({ jobId: row.jobId }).length > 0) return false;
      const job = input.ledger.getJob(row.jobId);
      return job !== null && currentInspectionOwed(input.ledger, job) !== null;
    }),
    revisionContinuations: digest.revisionContinuations.filter((row) => {
      if (!continuationAllowed(row) || !jobSeqUnchanged(row.jobId) ||
          input.ledger.listPendingDirectives({ jobId: row.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
          input.ledger.listPendingRebriefs({ jobId: row.jobId }).length > 0) return false;
      const job = input.ledger.getJob(row.jobId);
      return job !== null && pendingWorkRevision(input.ledger, job) !== null;
    }),
    prWithoutReview: digest.prWithoutReview.filter((row) => {
      if (!reviewOfferFencesHold(row.jobId) || input.ledger.onboardingProofDebt(row.jobId) !== null) return false;
      const job = input.ledger.getJob(row.jobId);
      // A review admitted for a new state flips the job (working/delivered →
      // in-review), which the phase-identity recheck above already catches;
      // the row-specific precondition here is only the PR link it names.
      return job !== null && job.prUrl !== null;
    }),
    conflictingPrs: digest.conflictingPrs.filter((row) => {
      if (!conflictFencesHold(row.jobId)) return false;
      const job = input.ledger.getJob(row.jobId);
      // The row-specific precondition restates its scope: a live PR-owing
      // lane only — a lane gone terminal, blocked or parked during the
      // compute retracts its conflict offer.
      if (job === null ||
          (job.status !== 'working' && job.status !== 'delivered' && job.status !== 'in-review') ||
          (job.deliverable !== null && job.deliverable !== 'pr')) return false;
      if (job.prUrl === null || parseGitLabMrLink(job.prUrl) === null) return true;
      const current = currentGitLabConflict({ ledger: input.ledger, worktrees: input.worktrees, jobId: row.jobId, now: now() });
      return current !== null && current.headSha === row.headSha && current.firstSeenAt === row.firstSeenAt &&
        current.prUrl === row.prUrl && current.branch === row.branch && current.gitlabEpisodeStartSeq === row.gitlabEpisodeStartSeq;
    }),
    stalledWorking,
  };
}

// ------------------------------------------------------------------
// Skills (in-repo source, driver-injected delivery)
// ------------------------------------------------------------------

export interface SkillModule {
  readonly name: string;
  readonly body: string;
}

/** `<package>/resources/silas-skills/` — src/ and dist/ both sit two levels
 * below the package root, so one relative path serves dev and built layouts. */
const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'resources', 'silas-skills');

/** The compiled verification capture helper (issue #159) shipped in `dist/`,
 * named absolutely in the wake prompt so lanes never hand-roll watchers. */
export const CAPTURE_HELPER_PATH = join(SKILLS_DIR, '..', '..', 'dist', 'verify', 'capture-cli.js');

export const SILAS_SKILL_NAMES = ['ops-dispatch', 'ledger-closeout'] as const;

/**
 * Load the silas operating skills from the shipped resources. Fail loud:
 * the wake prompt is the delivery mechanism, so a missing skill is a
 * broken install, not a silently smaller prompt.
 */
export function loadSilasSkills(
  names: readonly string[] = SILAS_SKILL_NAMES,
  skillsDir: string = SKILLS_DIR,
): readonly SkillModule[] {
  return names.map((name) => {
    const file = join(skillsDir, name, 'SKILL.md');
    let body: string;
    try {
      body = readFileSync(file, 'utf-8');
    } catch (error) {
      throw new Error(
        `silas skill "${name}" is unreadable at ${file} (${String(error)}); ` +
          'the product ships its ops skills under resources/silas-skills — restore them before hosting silas',
      );
    }
    const trimmed = body.trim();
    if (trimmed === '') {
      throw new Error(`silas skill "${name}" at ${file} is empty — the skill needs its instructions`);
    }
    return { name, body: trimmed };
  });
}

// ------------------------------------------------------------------
// The driver
// ------------------------------------------------------------------

/** The supervised-slot surface the driver needs (as bob-scheduler). */
export interface SilasSlot {
  ensure(options?: SpawnOptions): Promise<AgentHandle>;
}

export type SilasTriggerKind =
  | 'job.delivered'
  | 'job.minion-error'
  | 'round.verdict'
  | 'round.perkins-incomplete'
  | 'provider.restored'
  | 'verification.completed'
  | 'verification.lock-timeout'
  | 'job.amendment-accepted'
  | 'sweep';

export interface SilasTrigger {
  readonly kind: SilasTriggerKind;
  readonly jobId?: string;
}

/** The GitHub signal poll's single entry point (`GitHubSignalPoll` satisfies it). */
export interface GitHubPollPort {
  pollOnce(): Promise<GitHubPollTickResult>;
}

/** The GitLab signal poll's single entry point (`GitLabSignalPoll` satisfies it). */
export interface GitLabPollPort {
  pollOnce(): Promise<GitLabPollTickResult>;
}

/** The PR media publisher's tick (src/media/publisher.ts). */
export interface MediaPublisherPort {
  pollOnce(): Promise<unknown>;
}

/** Bind the supervisor's live per-agent views to the digest's lookup. This
 * is the one seam main.ts wires; it is a factory so the binding is testable
 * without booting the service (final independent review T2). The argument
 * is a GETTER, not the value: the lookup is late-bound exactly like the
 * engine's inline closure, so a construction-order change (or a
 * not-yet-assigned handle) can never freeze a null supervisor and silently
 * disable the stop truth for every lane (twelve-followthrough A4). */
export function supervisionLookup(
  getSupervisor: () => { readonly viewFor: (agentId: string) => AgentSupervisionView | null } | null,
): (agentId: string) => AgentSupervisionView | null {
  return (agentId) => getSupervisor()?.viewFor(agentId) ?? null;
}

export interface SilasDriverOptions {
  readonly slot: SilasSlot;
  readonly ledger: DigestLedger &
    Pick<LedgerApi, 'appendCustomEvent'> &
    /** Restart seeding of the wake gate (issue #217): the newest
     * `silas.wake` event's persisted fingerprint and timestamp. */
    Partial<Pick<LedgerApi, 'listEventsAfter'>>;
  readonly worktrees?: WorktreeListPort;
  readonly config: SilasConfig;
  /** The wake digest's {@link ComputeDigestInput.releaseEligibleAfterMs}. */
  readonly releaseEligibleAfterMs?: number;
  /** The ops surface Silas acts through: base URL + where the pairing token lives. */
  readonly ops: { readonly baseUrl: string; readonly configPath: string };
  readonly bus?: EventBus;
  /** The supervisor's live per-agent views — the digest reads the SAME stop
   * truth the board renders so a stopped lane is never woken as stalled. */
  readonly supervisionFor?: (agentId: string) => AgentSupervisionView | null;
  /** The fast GitHub signal poll, ticked on `[silas] poll_interval_ms`. */
  readonly githubPoll?: GitHubPollPort;
  /** The GitLab merge-request poll, ticked on the same interval. Each poll
   * fails and logs on its own, so one provider's throw never suppresses the
   * other's tick. */
  readonly gitlabPoll?: GitLabPollPort;
  /** PR media publication (docs/PR-MEDIA.md), ticked after both polls on the
   * same interval; its own failure never suppresses either poll. */
  readonly mediaPublisher?: MediaPublisherPort;
  /** Operating skills injected into every wake prompt (default: shipped resources). */
  readonly skills?: readonly SkillModule[];
  readonly blockersForRound?: BlockersForRound;
  readonly log?: Log;
  /** Issue #224 shadow wiring: the decision service asked for same-blocker
   * identity, the per-surface readiness gate, and the per-surface mode
   * reader. The ask is shadow-only (compute and record; the runtime
   * serves and the driver ignores the answer — the recurrence ladder
   * stays deterministic) and fires exclusively in `shadow` mode.
   * Omitting any of the three leaves the driver exactly as before. */
  readonly decisions?: Pick<DecisionService, 'decide'>;
  readonly readyForSurface?: (surface: string) => boolean;
  readonly modeForSurface?: (surface: string) => 'off' | 'shadow' | 'enforce' | null;
  /** Deterministic no-LLM pass hook (chief phase-3 seam, issue #163):
   * invoked at the top of every trigger — bus wake events and sweep ticks
   * alike — BEFORE any slot wake/LLM work. The pass must be bounded; the
   * driver serializes overlapping passes (one pass per observed state) and
   * records the outcome as a durable `silas.reconcile` health event (a
   * failure lands as `silas.reconcile-failed`, never as a completed pass).
   * A thrown error is logged and never breaks the driver. */
  readonly onDeterministicPass?: DeterministicPassHook;
  /** Clock + timer seams for tests. */
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
  readonly now?: () => number;
}

/** One deterministic pass observation: which trigger woke the driver and
 * whether a model turn was already open at that instant. */
export interface DeterministicPassContext {
  readonly trigger: SilasTriggerKind;
  readonly wakeInFlight: boolean;
}

/** A bounded no-LLM pass result. `ok: false` marks an incomplete/failed
 * pass (e.g. partial row failures) without a throw; the driver records it
 * as a failed pass and never as a completed reconciliation. Any other
 * entries become the recorded pass counts. */
export interface DeterministicPassResult extends Record<string, unknown> {
  readonly ok?: boolean;
}

/** A bounded no-LLM pass. A plain-object return value is recorded as the
 * pass counts on the `silas.reconcile` health event; void records none. */
export type DeterministicPassHook = (
  context: DeterministicPassContext,
) => void | DeterministicPassResult | Promise<void | DeterministicPassResult>;

interface DeterministicPassOutcome {
  readonly ok: boolean;
  readonly counts: Record<string, unknown> | null;
  readonly error: string | null;
  readonly durationMs: number;
}

const SILAS_WAKE_EVENTS: readonly string[] = ['job.delivered', 'job.minion-error', 'round.verdict', 'round.perkins-incomplete', 'provider.restored'];

/** A bus event worth waking Silas for: the standing kinds unconditionally;
 * verification traffic only when it is a failure or a capacity timeout. A
 * routine PASS must not mint an event wake (it would prompt on every green
 * run), but a failed completed run or a dropped queue waiter is exactly
 * the dependency transition the digest must reconsider. This reads the
 * event alone: a report-type job's `job.delivered` passes here for its
 * tick and pass, and `trigger` stops it before the wake (issue #643).
 * A correction the dispatch carried (`carried_by_dispatch`, issue #640) is
 * material but owes no continuation, because the first prompt holds it. Its
 * acceptance gets no tick, pass or wake: creating a corrected job triggers
 * nothing, like creating any other.
 */
export function silasWakeEvent(event: { readonly kind: string; readonly payload?: unknown }): boolean {
  if (SILAS_WAKE_EVENTS.includes(event.kind)) return true;
  if (event.kind === 'verification.lock-timeout') return true;
  // Owner rule 4: an accepted MATERIAL amendment owes one continuation now,
  // not at the next sweep (administrative ones owe nothing).
  if (event.kind === 'job.amendment-accepted') {
    if (typeof event.payload !== 'object' || event.payload === null) return false;
    const payload = event.payload as Record<string, unknown>;
    return payload['effect'] === 'material' && payload['carried_by_dispatch'] !== true;
  }
  if (event.kind === 'verification.completed') {
    const payload =
      typeof event.payload === 'object' && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : {};
    return payload['ok'] !== true;
  }
  return false;
}

export class SilasDriver {
  private readonly opts: SilasDriverOptions;
  private readonly log: Log;
  private readonly skills: readonly SkillModule[];
  private readonly now: () => number;
  private readonly setIntervalImpl: typeof setInterval;
  private readonly clearIntervalImpl: typeof clearInterval;
  private readonly unsubscribe: (() => void) | null = null;
  /** Same-blocker shadow dedupe (issue #224): pair keys already asked
   * this process. A spend guard, not a correctness contract — the ledger
   * record's request_hash is the analytical truth, and a restart may
   * re-ask. FIFO-evicted at 512 keys. */
  private readonly sameBlockerAsked = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;
  private mediaInFlight = false;
  private wakeInFlight: Promise<void> | null = null;
  private queuedTrigger: SilasTrigger | null = null;
  private passInFlight: Promise<DeterministicPassOutcome> | null = null;
  /** One follow-up pass owed for observations that arrived mid-pass. */
  private passRequeued = false;
  private lastPassOutcome: DeterministicPassOutcome | null = null;
  private disposed = false;
  // Wake gate state (issue #217): the fingerprint/digest of the last
  // DELIVERED wake, the timestamp of the newest persisted delivered event,
  // and the { handleId, briefHash } of the last operating-brief injection.
  // All are seeded at construction so a restart never re-wakes unchanged
  // state.
  private lastDeliveredFingerprint: string | null = null;
  private lastDeliveredAt: number | null = null;
  private lastDeliveredDigest: SilasOpsDigest | null = null;
  private lastBriefInjection: { readonly handleId: string; readonly briefHash: string } | null = null;
  /** Monotonic compaction counter: a compaction_end during an open wake
   * invalidates the injection the wake is about to record, so completion
   * must not write the marker back over the invalidation. */
  private compactionEpoch = 0;
  private briefWatchHandleId: string | null = null;
  private briefUnsubscribe: (() => void) | null = null;

  constructor(opts: SilasDriverOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.skills = opts.skills ?? loadSilasSkills();
    this.now = opts.now ?? Date.now;
    this.setIntervalImpl = opts.setInterval ?? setInterval;
    this.clearIntervalImpl = opts.clearInterval ?? clearInterval;
    this.seedWakeGate();
    if (opts.bus !== undefined) {
      this.unsubscribe = opts.bus.subscribe((event) => {
        if (!silasWakeEvent(event)) return;
        void this.trigger({ kind: event.kind as SilasTriggerKind, jobId: event.jobId ?? undefined });
      });
    }
  }

  /** Seed the wake gate from the newest persisted `silas.wake-delivered`
   * event (issue #217): a restart must not re-wake a digest Silas already
   * saw. The fingerprint comes from the event payload (wakes written before
   * this change carry none — then only the delivery timestamp seeds, and
   * the bounded safety re-look covers the gap). A read failure must never
   * take the driver down: the gate stays unseeded, which can only wake
   * once more, never skip forever. */
  private seedWakeGate(): void {
    if (this.opts.ledger.listEventsAfter === undefined) return;
    try {
      const [newest] = this.opts.ledger.listEventsAfter(0, {
        order: 'desc',
        kinds: ['silas.wake-delivered'],
        limit: 1,
      });
      if (newest === undefined) return;
      const payload =
        newest.payload !== null && typeof newest.payload === 'object'
          ? (newest.payload as Record<string, unknown>)
          : {};
      const fingerprint = payload['digest_fingerprint'];
      if (typeof fingerprint === 'string' && fingerprint !== '') {
        this.lastDeliveredFingerprint = fingerprint;
      }
      const deliveredAt = Date.parse(newest.ts);
      if (Number.isFinite(deliveredAt)) this.lastDeliveredAt = deliveredAt;
    } catch (error) {
      this.log('error', 'silas wake gate could not read its seed event', {
        error: String(error).slice(0, 300),
      });
    }
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** Fire-and-forget shadow ask for one same-blocker candidate pair
   * (issue #224). Compute-and-record only: the answer is ignored, the
   * recurrence ladder stays deterministic, and every failure is logged —
   * never thrown. Deduped per process by job + fingerprint pair; capped
   * so one digest can never enqueue unbounded asks. */
  private recordSameBlockerShadow(jobId: string, pair: SameBlockerPair): void {
    const decisions = this.opts.decisions;
    if (decisions === undefined) return;
    if (this.opts.readyForSurface?.(DECISION_SURFACE_SAME_BLOCKER) !== true) return;
    // Shadow-only: a legacy (modeless) surface would make an unrecorded
    // provider call, and enforce is a future host change — neither may
    // spend here.
    if (this.opts.modeForSurface?.(DECISION_SURFACE_SAME_BLOCKER) !== 'shadow') return;
    const key = `${jobId}\u0000${blockerFingerprint(pair.prior)}\u0001${blockerFingerprint(pair.current)}`;
    if (this.sameBlockerAsked.has(key)) return;
    if (this.sameBlockerAsked.size >= 512) {
      const oldest = this.sameBlockerAsked.values().next().value;
      if (oldest !== undefined) this.sameBlockerAsked.delete(oldest);
    }
    this.sameBlockerAsked.add(key);
    void decisions
      .decide(sameBlockerDecisionRequest(pair.prior, pair.current), { surface: DECISION_SURFACE_SAME_BLOCKER })
      .catch((error: unknown) => {
        this.log('error', 'same-blocker shadow ask failed; recurrence ladder unchanged', { job: jobId, error: String(error) });
      });
  }

  /** The fast GitHub signal poll timer (independent of the sweep). */
  get pollRunning(): boolean {
    return this.pollTimer !== null;
  }

  /** Start the periodic sweep and the fast GitHub signal poll (both
   * independent; event wakes are live from construction). */
  start(): void {
    if (!this.opts.config.enabled) {
      this.log('info', 'silas ops driver disabled by config — no slot wakes', {});
      return;
    }
    if (this.timer !== null || this.pollTimer !== null) return;
    if (this.opts.config.sweepIntervalMs <= 0) {
      this.log('info', 'silas sweep disabled (interval 0); event wakes stay live', {});
    } else {
      this.timer = this.setIntervalImpl(() => {
        void this.trigger({ kind: 'sweep' });
      }, this.opts.config.sweepIntervalMs);
      this.timer.unref?.();
      this.log('info', 'silas ops driver started', { sweepIntervalMs: this.opts.config.sweepIntervalMs });
    }
    if ((this.opts.githubPoll !== undefined || this.opts.gitlabPoll !== undefined) && this.opts.config.pollIntervalMs > 0) {
      this.pollTimer = this.setIntervalImpl(() => {
        void this.runPoll();
      }, this.opts.config.pollIntervalMs);
      this.pollTimer.unref?.();
      if (this.opts.githubPoll !== undefined) {
        this.log('info', 'silas github signal poll started', { pollIntervalMs: this.opts.config.pollIntervalMs });
      }
      if (this.opts.gitlabPoll !== undefined) {
        this.log('info', 'silas gitlab signal poll started', { pollIntervalMs: this.opts.config.pollIntervalMs });
      }
    }
  }

  stop(): void {
    if (this.timer !== null) {
      this.clearIntervalImpl(this.timer);
      this.timer = null;
    }
    if (this.pollTimer !== null) {
      this.clearIntervalImpl(this.pollTimer);
      this.pollTimer = null;
    }
    this.briefUnsubscribe?.();
    this.briefUnsubscribe = null;
    this.briefWatchHandleId = null;
    this.unsubscribe?.();
    this.disposed = true;
  }

  /**
   * One fast-poll tick. Each poll applies its mechanical mappings itself
   * (tier 0/1 within the existing mandate); this driver only owns the timer
   * and the loud failure surfaces. A tick arriving while the previous one is
   * still running is skipped — the next interval re-observes from the ledger.
   * The two providers are ticked under their own try/catch: a GitHub failure
   * never suppresses the GitLab read, and vice versa.
   */
  private async runPoll(): Promise<void> {
    const github = this.opts.githubPoll;
    const gitlab = this.opts.gitlabPoll;
    if ((github === undefined && gitlab === undefined) || this.disposed) return;
    if (this.pollInFlight) {
      this.log('info', 'signal poll still running — tick skipped', {});
      return;
    }
    this.pollInFlight = true;
    try {
      if (github !== undefined) {
        try {
          const result = await github.pollOnce();
          if (result.signals.length > 0) {
            this.log('info', 'github signal poll applied signals', {
              tracked: result.tracked,
              observed: result.observed,
              calls: result.calls,
              signals: result.signals.map((signal) => signal.kind),
            });
          }
        } catch (error) {
          // A failed poll must never take the service down: the next tick
          // retries and the ledger dedupe cursor makes a re-observation
          // idempotent.
          this.log('error', 'github signal poll failed', { error: String(error).slice(0, 300) });
        }
      }
      if (gitlab !== undefined) {
        try {
          const result = await gitlab.pollOnce();
          if (result.merged > 0) {
            this.log('info', 'gitlab signal poll applied merges', {
              tracked: result.tracked,
              reads: result.reads,
              observed: result.observed,
              merged: result.merged,
            });
          }
        } catch (error) {
          this.log('error', 'gitlab signal poll failed', { error: String(error).slice(0, 300) });
        }
      }
      // PR media publication can take minutes (uploads): it starts after
      // the provider observations but never holds the poll's in-flight
      // guard, so merge and CI signals keep their cadence.
      this.startMediaPublish();
    } finally {
      this.pollInFlight = false;
    }
  }

  /** One PR media publication tick on its own in-flight guard: a tick
   * arriving while the previous one still uploads is skipped. */
  private startMediaPublish(): void {
    const media = this.opts.mediaPublisher;
    if (media === undefined || this.disposed || this.mediaInFlight) return;
    this.mediaInFlight = true;
    void media
      .pollOnce()
      .catch((error: unknown) => {
        this.log('error', 'pr media publication tick failed', { error: String(error).slice(0, 300) });
      })
      .finally(() => {
        this.mediaInFlight = false;
      });
  }

  /**
   * One wake attempt. Never overlapping: a trigger arriving while a turn
   * is open queues ONE slot (latest wins — the next digest supersedes the
   * stale one) and runs after the open turn settles. A failed wake is
   * logged loud; the next sweep or event retries it.
   *
   * Every trigger records a durable `silas.tick` observation and then runs
   * the deterministic pass (coalescing onto an already-running pass, never
   * stacking a second) before the serialized wake path — so routine
   * follow-through keeps advancing while a long model turn is open, and
   * the health projection can tell a busy turn from a stopped scheduler.
   *
   * A report-type job's delivery ends after the pass (issue #643): it
   * neither wakes nor takes the queued slot. Its digest rows wait for the
   * next sweep or for a wake with another cause.
   */
  async trigger(trigger: SilasTrigger): Promise<void> {
    if (this.disposed) return;
    if (!this.opts.config.enabled) return;
    const wakeInFlight = this.wakeInFlight !== null;
    // The tick is the durable proof a timer/event observation happened —
    // independent of whether it led, queued or coalesced into a wake.
    this.recordHealthEvent('silas.tick', {
      trigger: trigger.kind,
      wake_in_flight: wakeInFlight,
      pass_in_flight: this.passInFlight !== null,
    });
    // Deterministic, bounded reconsideration happens before any LLM wake:
    // pending-duty reconciliation never waits for a model turn.
    await this.runDeterministicPass(trigger.kind, wakeInFlight);
    if (this.disposed) return;
    if (this.isReportDelivery(trigger)) {
      this.log('info', 'silas report delivery is for its commissioner — no wake', { job: trigger.jobId });
      return;
    }
    if (this.wakeInFlight !== null) {
      // A sweep never displaces a queued EVENT trigger (issue #217): the
      // event is context Silas must see, and a sweep that then finds an
      // unchanged digest would otherwise swallow it silently. A newer
      // event still supersedes an older queued one (latest wins).
      if (this.queuedTrigger !== null && this.queuedTrigger.kind !== 'sweep' && trigger.kind === 'sweep') {
        return;
      }
      this.queuedTrigger = trigger;
      return;
    }
    const run = this.runWake(trigger);
    this.wakeInFlight = run;
    try {
      await run;
    } finally {
      this.wakeInFlight = null;
      const queued = this.queuedTrigger;
      this.queuedTrigger = null;
      if (queued !== null && !this.disposed) {
        void this.trigger(queued).catch(() => {});
      }
    }
  }

  /** True for the delivery of a report-type job (review, artifact or
   * investigation; review and briefing-review lenses among them). A
   * PR-owing job (`pr`, or a legacy null) is not one. A job the ledger
   * cannot give answers false and is logged: fail toward waking. */
  private isReportDelivery(trigger: SilasTrigger): boolean {
    if (trigger.kind !== 'job.delivered') return false;
    const unreadable = (error: string): false => {
      this.log('error', 'silas could not read the delivered job — waking', { job: trigger.jobId ?? null, error });
      return false;
    };
    try {
      const job = trigger.jobId === undefined ? null : this.opts.ledger.getJob(trigger.jobId);
      if (job === null) return unreadable('the event names no job on the ledger');
      return job.deliverable !== null && isReportDeliverable(job.deliverable);
    } catch (error) {
      return unreadable(String(error).slice(0, 300));
    }
  }

  /** Persist one health observation; the ledger failing must never break
   * the driver (the next tick re-observes). */
  private recordHealthEvent(kind: string, payload: Record<string, unknown>): void {
    try {
      this.opts.ledger.appendCustomEvent({ kind, payload });
    } catch (error) {
      this.log('error', 'silas health event could not be persisted', { kind, error: String(error).slice(0, 300) });
    }
  }

  /**
   * Run the injected deterministic pass with one-pass-in-flight semantics:
   * a trigger arriving while a pass runs COALESCES onto that pass instead
   * of starting a second one. Only the pass's starter records the outcome:
   * `silas.reconcile` on success, `silas.reconcile-failed` on failure —
   * never a completed-reconciliation timestamp for a failed pass. When no
   * hook is wired the pass is a no-op and no reconcile event is emitted
   * (there is no reconciliation to claim).
   */
  private async runDeterministicPass(
    trigger: SilasTriggerKind,
    wakeInFlight: boolean,
  ): Promise<DeterministicPassOutcome> {
    const hook = this.opts.onDeterministicPass;
    if (hook === undefined) return { ok: true, counts: null, error: null, durationMs: 0 };
    if (this.passInFlight !== null) {
      // A fresh observation arrived while the pass ran: the in-flight pass
      // may already have read the ledger before this trigger's event was
      // committed, so ONE follow-up pass is owed. All coalesced triggers
      // await it: the first resumer starts it, the rest join the running
      // follow-up so nobody proceeds to the wake path ahead of it.
      this.passRequeued = true;
      await this.passInFlight;
      if (this.disposed) return { ok: true, counts: null, error: null, durationMs: 0 };
      if (!this.passRequeued) {
        if (this.passInFlight !== null) return this.passInFlight;
        return this.lastPassOutcome ?? { ok: true, counts: null, error: null, durationMs: 0 };
      }
      this.passRequeued = false;
      return this.runDeterministicPass(trigger, wakeInFlight);
    }
    const startedAt = this.now();
    const duration = (): number => Math.max(0, this.now() - startedAt);
    // The sentinel is installed BEFORE the hook runs: a hook whose
    // synchronous portion re-enters trigger() (e.g. publishes a wake-kind
    // event) must coalesce onto this pass, never start a second one.
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const run = (async (): Promise<DeterministicPassOutcome> => {
      await gate;
      try {
        const outcome = await hook({ trigger, wakeInFlight });
        const counts =
          typeof outcome === 'object' && outcome !== null && !Array.isArray(outcome)
            ? (outcome as Record<string, unknown>)
            : null;
        // A hook that returns `ok:false` had partial row failures: record
        // the honest failed pass, never a completed reconciliation.
        return { ok: counts === null || counts['ok'] !== false, counts, error: null, durationMs: duration() };
      } catch (error) {
        return { ok: false, counts: null, error: String(error).slice(0, 300), durationMs: duration() };
      }
    })();
    this.passInFlight = run;
    releaseGate();
    try {
      const outcome = await run;
      this.lastPassOutcome = outcome;
      if (outcome.ok) {
        this.recordHealthEvent('silas.reconcile', {
          trigger,
          ok: true,
          duration_ms: outcome.durationMs,
          wake_in_flight: wakeInFlight,
          ...(outcome.counts === null ? {} : { counts: outcome.counts }),
        });
        // Pass-ATTRIBUTED progress: only the deterministic pass emits this
        // marker, so health never credits unrelated lanes' transitions.
        const advanced = outcome.counts === null ? 0 : outcome.counts['advanced'];
        if (typeof advanced === 'number' && advanced > 0) {
          this.recordHealthEvent('silas.reconcile-advanced', { trigger, advanced });
        }
      } else {
        // A failed pass is recorded under its own kind so the board's
        // completed-reconciliation timestamp can never be advanced by a
        // failure while the last failure stays queryable on its own.
        this.recordHealthEvent('silas.reconcile-failed', {
          trigger,
          ok: false,
          duration_ms: outcome.durationMs,
          wake_in_flight: wakeInFlight,
          ...(outcome.counts === null ? {} : { counts: outcome.counts }),
          error: outcome.error,
        });
        this.log('error', 'deterministic pass incomplete', {
          error: outcome.error,
          ...(outcome.counts === null ? {} : { failures: outcome.counts['failures'] }),
        });
      }
      return outcome;
    } finally {
      this.passInFlight = null;
    }
  }

  /** True when an active decision's `recheckAt` passed since the last
   * DELIVERED wake (issue #218): the decision stopped covering, so an
   * unchanged fingerprint still warrants one look — exactly one, because
   * the delivered wake's timestamp then postdates every already-passed
   * recheck. Bounded paged read; a failing read is logged and answers
   * false — the gate can over-wake, never skip forever. */
  private decisionRecheckDue(): boolean {
    const listDecisions = this.opts.ledger.listDecisions;
    if (listDecisions === undefined) return false;
    try {
      const now = this.now();
      const pageSize = 500;
      for (let offset = 0; offset < 10_000; offset += pageSize) {
        const page = listDecisions.call(this.opts.ledger, { activeOnly: true, limit: pageSize, offset });
        for (const decision of page) {
          if (decision.recheckAt === null) continue;
          const due = Date.parse(decision.recheckAt);
          if (!Number.isFinite(due) || due > now) continue;
          if (this.lastDeliveredAt === null || due > this.lastDeliveredAt) return true;
        }
        if (page.length < pageSize) return false;
      }
      return false;
    } catch (error) {
      this.log('error', 'silas recheck gate could not read decisions', {
        error: String(error).slice(0, 300),
      });
      return false;
    }
  }

  /** Watch one session handle for compaction boundaries: a compacted
   * session may no longer hold the operating brief, so the next wake must
   * re-inject it (issue #217). One subscription per handle id; the epoch
   * also invalidates any injection a concurrently open wake is about to
   * record, so a compaction during a turn can never be overwritten by
   * that turn's completion. */
  private watchBriefCompaction(handle: AgentHandle): void {
    if (this.briefWatchHandleId === handle.id) return;
    this.briefUnsubscribe?.();
    this.briefUnsubscribe = null;
    this.briefWatchHandleId = null;
    try {
      this.briefUnsubscribe = handle.subscribe((event) => {
        if (event.type === 'compaction_end') {
          this.compactionEpoch += 1;
          // Clear the marker: the next wake re-injects the full brief.
          this.lastBriefInjection = null;
        }
      });
      this.briefWatchHandleId = handle.id;
    } catch (error) {
      this.log('error', 'silas brief compaction watch could not subscribe', {
        handleId: handle.id,
        error: String(error).slice(0, 300),
      });
    }
  }

  /** Compute the digest; wake the slot only when there is something to
   * do. An empty digest is suppressed for EVERY trigger (issue #243): with
   * the autopilot enforced, an event whose rows the code already handled
   * must not buy a max-thinking turn. Sweeps additionally skip digests
   * whose decision-relevant fingerprint is unchanged (issue #217) — unless
   * the bounded safety re-look elapsed (`[silas] unchanged_rewake_ms`) or a
   * recorded decision recheck passed since the last delivered wake (#218; a
   * due recheck wakes even when the digest is empty, because the decision
   * that stopped covering may be re-suppressing rows). */
  private async runWake(trigger: SilasTrigger): Promise<void> {
    let digest: SilasOpsDigest;
    try {
      digest = await computeSilasDigest({
        ledger: this.opts.ledger,
        ...(this.opts.worktrees !== undefined ? { worktrees: this.opts.worktrees } : {}),
        blockersForRound: this.opts.blockersForRound ?? consolidatedBlockersFor(this.opts.ledger),
        config: this.opts.config,
        trigger: trigger.kind,
        now: this.now,
        ...(this.opts.releaseEligibleAfterMs !== undefined ? { releaseEligibleAfterMs: this.opts.releaseEligibleAfterMs } : {}),
        ...(this.opts.supervisionFor !== undefined ? { supervisionFor: this.opts.supervisionFor } : {}),
        ...(this.opts.decisions !== undefined
          ? { onSameBlockerPair: (jobId: string, pair: SameBlockerPair) => this.recordSameBlockerShadow(jobId, pair) }
          : {}),
      });
    } catch (error) {
      this.log('error', 'silas digest computation failed', { trigger: trigger.kind, error: String(error) });
      return;
    }
    const actionable = digestActionCount(digest);
    const fingerprint = digestFingerprint(digest);
    const recheckDue = this.decisionRecheckDue();
    if (actionable === 0 && !recheckDue) {
      // Issue #243: with families enforced the autopilot has already handled
      // the rows an event raised, so the recomputed digest is empty and the
      // event must not buy a max-thinking turn. LLM Silas wakes only when
      // rows remain that need judgment. A due #218 decision recheck still
      // wakes (the decision that stopped covering may re-suppress rows).
      this.log('info', 'silas wake found nothing actionable', { trigger: trigger.kind });
      return;
    }
    if (trigger.kind === 'sweep') {
      const unchanged = this.lastDeliveredFingerprint === fingerprint;
      if (unchanged && !recheckDue) {
        const sinceDelivered =
          this.lastDeliveredAt === null ? Number.POSITIVE_INFINITY : Math.max(0, this.now() - this.lastDeliveredAt);
        // unchanged_rewake_ms = 0: never re-wake an unchanged digest.
        if (this.opts.config.unchangedRewakeMs === 0 || sinceDelivered < this.opts.config.unchangedRewakeMs) {
          this.log('info', 'silas sweep unchanged', {
            fingerprint: fingerprint.slice(0, 12),
            sinceDeliveredMs: Number.isFinite(sinceDelivered) ? sinceDelivered : null,
          });
          return;
        }
      }
    }
    // Delta rows since the last delivered wake (issue #217): null when
    // no previous digest is held — the first wake after a restart sends
    // the full digest once.
    const delta = this.lastDeliveredDigest === null ? null : digestDelta(this.lastDeliveredDigest, digest);
    // The wake marker lands BEFORE the prompt (attempt semantics — the
    // #214 yield telemetry attributes Silas's in-turn actions to the
    // wake that prompted them, and the board's last-wake display reads
    // it); the DELIVERED marker with the gate fingerprint lands after.
    try {
      this.opts.ledger.appendCustomEvent({
        kind: 'silas.wake',
        ...(trigger.jobId !== undefined ? { jobId: trigger.jobId } : {}),
        payload: { trigger: trigger.kind, actionable },
      });
    } catch (error) {
      this.log('error', 'silas wake event could not be persisted', { error: String(error) });
    }
    let handle: AgentHandle;
    try {
      handle = await this.opts.slot.ensure();
    } catch (error) {
      this.log('error', 'silas wake failed', { trigger: trigger.kind, error: String(error) });
      return;
    }
    this.watchBriefCompaction(handle);
    const briefHash = silasBriefHash({ skills: this.skills, ops: this.opts.ops });
    const injectBrief =
      this.lastBriefInjection === null ||
      this.lastBriefInjection.handleId !== handle.id ||
      this.lastBriefInjection.briefHash !== briefHash;
    const prompt = buildWakePrompt({
      digest,
      trigger,
      skills: this.skills,
      ops: this.opts.ops,
      digestFingerprint: fingerprint,
      ...(delta !== null ? { delta } : {}),
      briefInjection: injectBrief ? 'full' : { hash: briefHash },
    });
    const epochAtPrompt = this.compactionEpoch;
    try {
      await handle.prompt(prompt, { owner: 'silas-driver' });
    } catch (error) {
      // A failed wake must never take the service down (unhandled
      // rejections are fatal in main): log loud; the next sweep or event
      // retries, and the digest recomputes from the ledger anyway. The
      // gate markers stay untouched — only a DELIVERED wake may advance
      // them (issue #217).
      this.log('error', 'silas wake failed', { trigger: trigger.kind, error: String(error) });
      return;
    }
    // Delivered marker + gate seed AFTER delivery (issue #217): the event
    // carries the fingerprint of the last DELIVERED wake, so a restart
    // seeds exactly what Silas has already seen.
    try {
      this.opts.ledger.appendCustomEvent({
        kind: 'silas.wake-delivered',
        ...(trigger.jobId !== undefined ? { jobId: trigger.jobId } : {}),
        payload: { trigger: trigger.kind, actionable, digest_fingerprint: fingerprint },
      });
    } catch (error) {
      this.log('error', 'silas delivered-wake event could not be persisted', { error: String(error) });
    }
    this.lastDeliveredFingerprint = fingerprint;
    this.lastDeliveredAt = this.now();
    this.lastDeliveredDigest = digest;
    // A compaction that fired during the prompt invalidated this
    // injection before it could be recorded — leave the marker clear so
    // the next wake re-injects the brief (the epoch guard, not the
    // null-check race).
    if (injectBrief && this.compactionEpoch === epochAtPrompt) {
      this.lastBriefInjection = { handleId: handle.id, briefHash };
    }
    this.log('info', 'silas wake delivered', {
      trigger: trigger.kind,
      actionable,
      ...(delta !== null
        ? { delta: { added: delta.added.length, changed: delta.changed.length, resolved: delta.resolved.length } }
        : {}),
      brief: injectBrief ? 'injected' : 'unchanged',
    });
  }
}

// ------------------------------------------------------------------
// Wake prompt (the skills' delivery vehicle)
// ------------------------------------------------------------------

export function buildWakePrompt(input: {
  digest: SilasOpsDigest;
  trigger: SilasTrigger;
  skills: readonly SkillModule[];
  ops: { readonly baseUrl: string; readonly configPath: string };
  /** Fingerprint of the digest's decision-relevant content (issue #217):
   * rendered as its own line so telemetry can attribute every wake — full
   * or delta — to a stable digest identity. */
  readonly digestFingerprint?: string;
  /** Delta rows since the last delivered wake (issue #217): when present,
   * the prompt carries added/changed/resolved rows plus the authenticated
   * pointer to the full digest instead of the full digest JSON. Omitted =
   * the full digest (first wake of a session, or any caller predating the
   * delta path). */
  readonly delta?: DigestDelta;
  /** Brief injection mode (issue #217): 'full' inlines the static
   * operating brief (orders, ops surface, skills); a hash replaces the
   * whole brief with the single unchanged-marker line (the session
   * already holds it; the hash proves which version). Omitted = 'full'. */
  readonly briefInjection?: 'full' | { readonly hash: string };
}): string {
  const digestJson = JSON.stringify(input.digest, null, 2);
  const briefSection =
    typeof input.briefInjection === 'object' && input.briefInjection !== null
      ? [
          '## Operating brief unchanged',
          '',
          `Operating brief unchanged (hash ${input.briefInjection.hash.slice(0, 16)}) — the orders,`,
          'ops surface, capture helper and skills injected earlier in this',
          'session still apply. Assess ALL outstanding work through the full',
          'digest (the pointer in the digest section below) before acting on',
          'a delta.',
        ]
      : silasBriefSections(input);
  const digestIntro =
    input.delta === undefined
      ? [
          'The digest below lists every lane awaiting ops follow-through,',
          'computed from the ledger moments ago.',
        ]
      : [
          'The delta below lists the rows that changed since your last',
          'delivered wake — added, changed and resolved. It is NOT the full',
          'picture: assess all outstanding work through the full digest the',
          'pointer names before acting.',
        ];
  const fingerprintLine =
    input.digestFingerprint === undefined ? [] : [`Digest fingerprint: ${input.digestFingerprint}`];
  const digestSection =
    input.delta === undefined
      ? ['## Digest (actionable states, JSON)', '', ...fingerprintLine, fingerprintLine.length > 0 ? [''] : [], '```json', digestJson, '```'].flat()
      : [
          '## Digest delta (since the last delivered wake)',
          '',
          ...fingerprintLine,
          '',
          ...(input.delta.added.length > 0
            ? ['Added rows:', '', '```json', JSON.stringify(input.delta.added.map((e) => ({ category: e.category, ...e.row })), null, 2), '```', '']
            : []),
          ...(input.delta.changed.length > 0
            ? ['Changed rows:', '', '```json', JSON.stringify(input.delta.changed.map((e) => ({ category: e.category, ...e.row })), null, 2), '```', '']
            : []),
          ...(input.delta.resolved.length > 0
            ? [
                'Resolved rows (no longer in the digest):',
                '',
                '```json',
                JSON.stringify(input.delta.resolved.map((e) => ({ category: e.category, key: e.key })), null, 2),
                '```',
                '',
              ]
            : []),
          ...(input.delta.added.length + input.delta.changed.length + input.delta.resolved.length === 0
            ? ['No digest rows changed since the last delivered wake — this is a', 'bounded re-look or a recheck that came due.', '']
            : []),
          `Full digest: GET ${input.ops.baseUrl}/api/silas/digest — authenticate like`,
          'every ops call (the same pairing token); the response is the',
          'current computed digest JSON.',
        ];
  return [
    `Silas ops wake — trigger: ${input.trigger.kind}${input.trigger.jobId !== undefined ? ` (job ${input.trigger.jobId})` : ''}`,
    '',
    ...digestIntro,
    '',
    ...briefSection,
    '',
    ...digestSection,
    '',
    'Reply with a short completion note: what you did per lane, or why you',
    'left it untouched.',
  ].join('\n');
}
