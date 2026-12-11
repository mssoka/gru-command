import type { EventRecord, JobSummary, LedgerApi, ObligationRecord } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import type { DeterministicPassHook } from './silas-driver.js';
import {
  reconcilePhaseHandoffs,
  reconcileUnmarkedHandbacks,
  type FollowThroughDeps,
  type FollowThroughNotifications,
  type PhaseReconcileReport,
  type UnmarkedReconcileReport,
} from './obligations.js';
import { REPORT_BACKFILL_EVENT, REPORT_COMMISSIONER_GRACE_MS, reportHoldingCommissioner } from '../ledger/obligations.js';
import { isJobTerminal } from '../ledger/states.js';
import {
  BRIEFING_REVIEW_LENS_CLOSED,
  BRIEFING_REVIEW_OBLIGATION_ACTION,
  BRIEFING_REVIEW_VERDICT,
  lensRoundEnd,
  readVerdict,
  type LensRoundEnd,
} from '../briefing-review/events.js';
import {
  BRIEFING_REVIEW_JOB_PREFIX,
  lensJobBinding,
  lensJobId,
  type BriefingReviewLens,
} from '../briefing-review/types.js';
import { settleDirectivesFromEvidence, type DirectiveEvidenceReport } from './rebrief-recovery.js';
import {
  reconcileInterruptedDispatches,
  type InterruptedDispatchReport,
} from './interrupted-dispatch.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Durable round-robin cursor scopes for the unmarked hand-back windows
 * (issue #163 review): a persistently failing prefix must not starve the
 * later eligible deliveries/cards. Both windows page independently.
 */
const UNMARKED_DELIVERIES_SCOPE = 'unmarked-handback-deliveries';
const UNMARKED_CARDS_SCOPE = 'unmarked-handback-cards';

/** Durable round-robin cursors for the report-closure scans (issue #220):
 * a persistently unresolved prefix must never hide older reports whose
 * target merged or whose obligation open was lost. */
const REPORT_BACKSTOP_SCOPE = 'report-obligation-backstop';
const REPORT_SUPERSEDE_SCOPE = 'report-closure-supersede';
/** A provable supersede that waits for the report job's live directive
 * control to close first (the note names it). */
const REPORT_SUPERSEDE_DEFERRED_EVENT = 'report.supersede-deferred';

/**
 * The bounded, non-LLM durable reconciliation pass (issue #163).
 *
 * A Silas model turn can run for a long time; the fleet's routine
 * follow-through must not wait behind it. This pass is deliberately
 * mechanical and read-mostly: it re-reads the durable record and finishes
 * only the transitions whose evidence already exists —
 *
 *  1. directive requests whose correlated admission/terminal delivery
 *     landed (settlement, never re-dispatch);
 *  2. explicitly marked phase handoffs whose validated completion landed
 *     (the owed decision is recorded durably and published machine-side);
 *  3. unmarked blocked-lane hand-backs whose obligation/card write was
 *     lost to a crash window;
 *  4. report-type jobs whose review target provably merged or moved past
 *     the reviewed head (issue #220 auto-supersede — the commissioner's
 *     owed disposition retires with its target), and Nefario lens jobs
 *     whose review round ended (issue #612 — the lens's result is already
 *     on the review's verdict events);
 *  5. initial dispatches interrupted between their recorded handoff and
 *     their first minion (issue #560) — blocked with a durable note and one
 *     action-required card, never re-dispatched and never swept.
 *
 * It never dispatches a worker, never awaits a worker's terminal result,
 * never rings the owner, never creates a second Silas session and never
 * reopens delivered/parked/terminal work. Every step is idempotent, so a
 * duplicate trigger or an overlapping process coalesces onto at most one
 * accepted next action per phase. Bounded page budgets with durable
 * round-robin cursors keep old/failing/dispositioned rows from starving
 * later eligible work.
 *
 * The boot-time reconcilers keep their richer judgment (escalation notes
 * and cards for admission-unknown requests); this pass only advances on
 * positive evidence and leaves unknown outcomes visible and untouched.
 */
export interface DurableReconcileDeps {
  readonly ledger: LedgerApi;
  readonly notifications: FollowThroughNotifications;
  readonly log?: Log;
}

export interface DurableReconcileBudget {
  /** Directive evidence pages (each ≤1000 rows). Default 200 × 5. */
  readonly directivePageSize?: number;
  readonly directiveMaxPages?: number;
  /** Phase-handoff pages. Default 100 × 4 per tick. */
  readonly phasePageSize?: number;
  readonly phaseMaxPages?: number;
  /** Unmarked hand-back candidates per pass and window. Default 100. */
  readonly handbackLimit?: number;
  /** Report-closure page size (rows per scan page). Default 200. */
  readonly reportLimit?: number;
  /** Report-closure pages per scan per tick. Default 4. */
  readonly reportMaxPages?: number;
}

export interface DurableReconcileReport extends Record<string, unknown> {
  /** false when at least one row/transition failed — the driver records a
   * failed pass, never a completed-reconciliation success. */
  readonly ok: boolean;
  readonly directives: DirectiveEvidenceReport;
  readonly phases: PhaseReconcileReport;
  readonly handbacks: UnmarkedReconcileReport;
  /** Issue #220: report-job auto-supersede (merged target / moved head). */
  readonly reports: ReportClosureReport;
  /** Issue #560: initial dispatches interrupted before their first minion,
   * surfaced as blocked with one action-required card each. */
  readonly interruptedDispatches: InterruptedDispatchReport;
  /** Rows examined across all passes and windows (including the interrupted
   * dispatch candidates this report carries separately). */
  readonly examined: number;
  /** Durable transitions this pass completed (settlements, hand-backs,
   * publications, stale-intent closes). */
  readonly advanced: number;
  /** Per-row failures this pass could not finish (retried next pass). */
  readonly failures: number;
}

/** Issue #220 report-closure scan result. `examined` counts delivered
 * report-type jobs visited; `superseded` the durable retires; `opened`
 * the handbacks whose obligation open the crash backstop recovered;
 * `published` the action-required cards newly posted; `failed` rows that
 * threw (retried next pass — a partial pass is never reported as fully
 * reconciled). */
export interface ReportClosureReport extends Record<string, unknown> {
  readonly examined: number;
  readonly superseded: number;
  readonly opened: number;
  /** Nefario lens debts answered by the lens's accepted result (GH-505). */
  readonly answered: number;
  /** Delivered Nefario lens jobs closed because their review round ended (#612). */
  readonly lensesClosed: number;
  /** Held debts made due early because their commissioning job ended (#642). */
  readonly raised: number;
  readonly published: number;
  readonly failed: number;
}

export function reconcileDurableWork(
  deps: DurableReconcileDeps,
  budget: DurableReconcileBudget = {},
): DurableReconcileReport {
  const followThrough: FollowThroughDeps = {
    ledger: deps.ledger,
    notifications: deps.notifications,
    ...(deps.log !== undefined ? { log: deps.log } : {}),
  };
  const directives = settleDirectivesFromEvidence(deps, {
    pageSize: budget.directivePageSize ?? 200,
    maxPages: budget.directiveMaxPages ?? 5,
  });
  const phases = reconcilePhaseHandoffs(followThrough, {
    pageSize: budget.phasePageSize ?? 100,
    maxPages: budget.phaseMaxPages ?? 4,
  });
  const handbacks = reconcileUnmarkedHandbacks(followThrough, {
    limit: budget.handbackLimit ?? 100,
    deliveriesCursor: deps.ledger.readReconcileCursor(UNMARKED_DELIVERIES_SCOPE) ?? 0,
    cardsCursor: deps.ledger.readReconcileCursor(UNMARKED_CARDS_SCOPE) ?? 0,
  });
  deps.ledger.writeReconcileCursor({
    scope: UNMARKED_DELIVERIES_SCOPE,
    cursor: handbacks.deliveriesCursor ?? 0,
  });
  deps.ledger.writeReconcileCursor({
    scope: UNMARKED_CARDS_SCOPE,
    cursor: handbacks.cardsCursor ?? 0,
  });
  const reports = reconcileReportClosures(deps, {
    pageSize: budget.reportLimit ?? 200,
    ...(budget.reportMaxPages !== undefined ? { maxPages: budget.reportMaxPages } : {}),
  });
  const interruptedDispatches = reconcileInterruptedDispatches({
    ledger: deps.ledger,
    notifications: deps.notifications,
    ...(deps.log !== undefined ? { log: deps.log } : {}),
  });
  const failures =
    directives.failed + phases.failed + handbacks.failed + reports.failed + interruptedDispatches.failed;
  return {
    ok: failures === 0,
    directives,
    phases,
    handbacks,
    reports,
    interruptedDispatches,
    examined:
      directives.examined +
      phases.examined +
      handbacks.deliveries +
      handbacks.cards +
      reports.examined +
      interruptedDispatches.examined,
    advanced:
      directives.completed +
      phases.completed +
      phases.published +
      phases.closed +
      handbacks.recovered +
      handbacks.published +
      reports.superseded +
      reports.lensesClosed +
      reports.opened +
      reports.raised +
      reports.published +
      interruptedDispatches.blocked.length,
    failures,
  };
}

/**
 * Report-job closure (issue #220): handback debt recovery, the
 * commissioner's action-required card, and auto-supersede. Reads ledger
 * rows plus each candidate's own persisted native evidence files (session
 * transcript, producers, lock) — never probes repositories or worktrees.
 *
 *  1. BACKSTOP — a working/delivered report-type job with a lost status or
 *     handback transition is recovered only from its settled, exact successful
 *     native delivery with matching receipt and positive physical cessation.
 *     A proven working report advances to delivered; code-candidate cleanliness
 *     is not required for this report duty.
 *     Legacy NULL rows are deliberately excluded: the backfill CLI owns
 *     those and the owner reviews its dry-run list before anything writes.
 *  2. CARD — every LIVE report obligation that is DUE (not one the backfill
 *     already surfaced to the owner via its dry-run list) gets ONE
 *     stable-kind action-required card, deduped across passes and restarts.
 *     A debt held for its commissioning job (issue #642, a future `dueAt`)
 *     gets none: once that job has ended or no longer exists the pass makes
 *     the debt due and cards it, and a debt that reaches its `dueAt` first is
 *     carded then. Both cards name which happened. A commissioning job that is
 *     merely `blocked` or `in-review`, or whose minion is idle, keeps it.
 *     A held debt about to be raised or carded is superseded here instead
 *     when step 3's proof already holds, so it never reaches Gru. A Nefario
 *     lens job comes before the card ({@link reconcileLensJob}): its accepted
 *     result answers its debt, and once its review round has ended the
 *     delivered job closes to done (#612).
 *  3. SUPERSEDE — the findings die with their target: when the ledger
 *     proves the target PR merged, or its head moved past the reviewed
 *     sha, the owed disposition retires mechanically (obligation settled
 *     as superseded, `report.superseded` recorded, job delivered → done)
 *     before any LLM wake.
 *
 *     The moved-head proof is LEDGER-OBSERVABLE ONLY: the reviewed sha
 *     must have been observed as branch state, and the latest observation
 *     must differ. That cannot distinguish a forward push from a
 *     force-push rewind — the ledger holds no ancestry graph — so the
 *     pass states the rule it can prove rather than probing repositories
 *     from the deterministic path.
 *
 * Both scans keyset-page by rowid under durable round-robin cursors, so
 * an unchanged prefix never starves older rows; the cursors reset on the
 * tail so re-observations start over.
 */
export function reconcileReportClosures(
  deps: DurableReconcileDeps,
  budget: { pageSize?: number; maxPages?: number } = {},
): ReportClosureReport {
  const pageSize = budget.pageSize ?? 200;
  const maxPages = Math.max(1, budget.maxPages ?? 4);
  let superseded = 0;
  let failed = 0;
  let examined = 0;
  let opened = 0;
  let answered = 0;
  let lensesClosed = 0;
  let raised = 0;
  let published = 0;
  // One review's round end, read once per pass for all of its lens jobs. Safe
  // to hold for the pass: nothing it writes arms, decides or pushes back a review.
  const roundEnds = new Map<string, LensRoundEnd | null>();

  // (1+2) Backstop + card, paged under a durable cursor.
  let backstopCursor = deps.ledger.readReconcileCursor(REPORT_BACKSTOP_SCOPE) ?? 0;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = deps.ledger.listReportHandbackRecoveryJobs(pageSize, { cursor: backstopCursor });
    if (rows.length === 0) {
      backstopCursor = 0;
      break;
    }
    for (const job of rows) {
      examined += 1;
      try {
        const recovered = deps.ledger.reconcileReportHandback(job.id);
        const active = recovered?.obligation ?? deps.ledger.findReportObligation(job.id);
        if (recovered?.created === true) opened += 1;
        const live = active !== null && (active.state === 'open' || active.state === 'waiting' || active.state === 'suspended');
        if (job.id.startsWith(BRIEFING_REVIEW_JOB_PREFIX)) {
          const lens = reconcileLensJob(deps, job.id, live ? active : null, roundEnds);
          if (lens.answered) answered += 1;
          if (lens.closed) lensesClosed += 1;
          if (lens.answered || lens.closed) continue;
        }
        if (active === null || (active.state !== 'open' && active.state !== 'waiting' && active.state !== 'suspended')) {
          // An ineligible-but-present delivery is examined, not failed. A
          // delivered report with no delivery event at all is ledger damage:
          // count it and say so instead of passing silently.
          if (active === null && job.status === 'delivered' &&
              deps.ledger.latestJobEvent(job.id, 'job.delivered') === null) {
            failed += 1;
            deps.log?.('error', 'delivered report job has no delivery event — cannot open its obligation', { job: job.id });
          }
          continue; // report acceptance or an ineligible delivery is not completion
        }
        // The card: live debts only. A backfilled debt was surfaced to the
        // owner as a dry-run row before --apply, so carding it here would
        // page the owner once per legacy row.
        if ((active.state === 'open' || active.state === 'waiting') &&
            deps.ledger.latestJobEvent(job.id, REPORT_BACKFILL_EVENT) === null) {
          // Issue #642: a `dueAt` means the debt was held for its
          // commissioning job first. That job ending is the one reason to
          // raise it early; until it is due it reaches nobody else.
          const holder = active.dueAt === null ? null : reportHoldingCommissioner(job);
          const ended = holder === null ? null : commissioningJobEnded(deps.ledger, holder);
          const notYetDue = active.dueAt !== null && Date.parse(active.dueAt) > Date.now();
          if (notYetDue && ended === null) continue;
          // A held debt whose target is already provably dead is retired, not
          // handed to Gru: a commissioner's own PR merging is how its job
          // usually ends, and the supersede scan below runs after this one.
          if (holder !== null && retireDeadTargetReport(deps, deps.ledger.getJob(job.id))) {
            superseded += 1;
            continue;
          }
          if (notYetDue && ended !== null &&
              deps.ledger.raiseReportObligation({ jobId: job.id, reason: ended }).raised) {
            raised += 1;
          }
          const notificationKind = `silas.report-handback.${job.id}`;
          // 'active' (unresolved) dedupe, not 'any': a card someone resolved
          // WITHOUT settling the report must not silence the debt forever —
          // the next pass posts a fresh action for the still-open obligation.
          if (deps.ledger.findNotificationByKind(notificationKind, 'active') === null) {
            const whyGru = holder === null
              ? ''
              : `Raised to Gru: ${ended ?? `commissioner ${holder} did not settle it within ${REPORT_HOLD_HOURS} hours`}. `;
            deps.notifications.postIncident({
              kind: notificationKind,
              routing: 'action-required',
              severity: 'info',
              title: `${job.deliverable} report handback on ${job.id} — disposition owed`,
              detail:
                `${whyGru}Commissioner ${job.commissioner ?? 'gru'} owes one disposition for the delivered ` +
                `${job.deliverable} report (obligation ${active.id}): acted (route the findings as a directive ` +
                'to the target lane), dismissed (with a reason), or superseded. The target is ' +
                `${job.targetRef ?? 'unrecorded'}.`,
              dedupe: 'unacked',
            });
            published += 1;
          }
        }
      } catch (error) {
        failed += 1;
        deps.log?.('error', 'report obligation backstop failed', {
          job: job.id,
          error: String(error).slice(0, 300),
        });
      }
    }
    const last = rows[rows.length - 1];
    const rowid = last === undefined ? null : deps.ledger.jobRowid(last.id);
    if (rowid === null || rows.length < pageSize) {
      backstopCursor = 0;
      break;
    }
    backstopCursor = rowid;
  }
  deps.ledger.writeReconcileCursor({ scope: REPORT_BACKSTOP_SCOPE, cursor: backstopCursor });

  // (3) Auto-supersede, paged under its own durable cursor.
  let supersedeCursor = deps.ledger.readReconcileCursor(REPORT_SUPERSEDE_SCOPE) ?? 0;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = deps.ledger.listReportClosureCandidates(pageSize, { cursor: supersedeCursor });
    if (rows.length === 0) {
      supersedeCursor = 0;
      break;
    }
    for (const job of rows) {
      try {
        if (retireDeadTargetReport(deps, job)) superseded += 1;
      } catch (error) {
        failed += 1;
        deps.log?.('error', 'report auto-supersede failed', {
          job: job.id,
          error: String(error).slice(0, 300),
        });
      }
    }
    const last = rows[rows.length - 1];
    const rowid = last === undefined ? null : deps.ledger.jobRowid(last.id);
    if (rowid === null || rows.length < pageSize) {
      supersedeCursor = 0;
      break;
    }
    supersedeCursor = rowid;
  }
  deps.ledger.writeReconcileCursor({ scope: REPORT_SUPERSEDE_SCOPE, cursor: supersedeCursor });

  return { examined, superseded, opened, answered, lensesClosed, raised, published, failed };
}

/**
 * One Nefario lens job's report (GH-505, #612).
 *
 * An accepted lens result IS the disposition of that lens's own report. The
 * debt only opens here because the lane's turn ended after it submitted, so
 * it is settled as acted instead of paging Gru once per lens.
 *
 * A delivered lens job whose review round has ended ({@link lensRoundEnd}:
 * decided, pushed back, or superseded by a later review in its chain) owes
 * nothing more, so it closes delivered → done with one
 * `briefing.review-lens-closed` event, and the ordinary lane release then
 * frees its lane. The result itself, findings included, stays on the
 * review's `briefing.review-verdict` events. The same rule closes the lens
 * jobs of rounds that ended before it existed.
 *
 * A lens that never submitted still has its debt open. A decided round
 * settles that debt as superseded with the close. A push-back or a later
 * review does not: a tier raise re-opens a pushed-back review, and a later
 * review in the chain can be another heist under the same title, so that
 * lens stays with the ordinary card path for Gru to judge. A round still in
 * progress, a lens job with live directive control (its follow-through
 * delivers first), and a job that only borrows a lens id are left alone.
 */
function reconcileLensJob(
  deps: Pick<DurableReconcileDeps, 'ledger'>,
  jobId: string,
  liveDebt: ObligationRecord | null,
  roundEnds: Map<string, LensRoundEnd | null>,
): { readonly answered: boolean; readonly closed: boolean } {
  const accepted = deps.ledger.latestJobEvent(jobId, BRIEFING_REVIEW_VERDICT);
  const answered = liveDebt !== null && accepted !== null;
  if (answered) {
    deps.ledger.settleObligation({
      obligationId: liveDebt.id,
      settlement: {
        kind: 'executed-action',
        action: BRIEFING_REVIEW_OBLIGATION_ACTION,
        evidenceEventSeq: accepted.seq,
        evidenceEventKind: BRIEFING_REVIEW_VERDICT,
      },
    });
  }
  return { answered, closed: closeEndedLensJob(deps, { jobId, accepted, debtOpen: liveDebt !== null && !answered, roundEnds }) };
}

/** The review and lens one lens job serves: from its own accepted result,
 * which is only ever recorded against the deterministic job of an armed lens,
 * or, for a lens that never submitted one, from the review markers on its
 * briefing (that one job's full row). Null for a job that only borrows the
 * prefix. */
function lensBindingOf(
  deps: Pick<DurableReconcileDeps, 'ledger'>,
  jobId: string,
  accepted: EventRecord | null,
): { readonly reviewId: string; readonly lens: BriefingReviewLens } | null {
  const result = accepted === null ? null : readVerdict(accepted);
  if (result !== null && lensJobId(result.reviewId, result.lens) === jobId) return { reviewId: result.reviewId, lens: result.lens };
  return lensJobBinding(jobId, deps.ledger.getJobWithBriefing(jobId)?.briefing ?? null);
}

function closeEndedLensJob(
  deps: Pick<DurableReconcileDeps, 'ledger'>,
  input: {
    readonly jobId: string;
    readonly accepted: EventRecord | null;
    /** The lens never answered and its report debt is still owed. */
    readonly debtOpen: boolean;
    readonly roundEnds: Map<string, LensRoundEnd | null>;
  },
): boolean {
  const { jobId, accepted, debtOpen, roundEnds } = input;
  if (deps.ledger.getJob(jobId)?.status !== 'delivered') return false;
  const binding = lensBindingOf(deps, jobId, accepted);
  if (binding === null) return false;
  if (!roundEnds.has(binding.reviewId)) roundEnds.set(binding.reviewId, lensRoundEnd(deps.ledger, binding.reviewId));
  const end = roundEnds.get(binding.reviewId) ?? null;
  if (end === null || !end.review.lenses.includes(binding.lens)) return false;
  // Only a decision is final for a lens that never answered.
  if (debtOpen && end.reason !== 'decided') return false;
  if (deps.ledger.doneBlockers(jobId).length > 0) return false;
  deps.ledger.retireDeliveredReport({
    jobId,
    reason: `Nefario ${binding.lens} lens: ${end.detail}; its result stays on the review's verdict events`,
    event: {
      kind: BRIEFING_REVIEW_LENS_CLOSED,
      lens: binding.lens,
      payload: {
        review_id: binding.reviewId,
        chain_key: end.review.chainKey,
        round: end.review.round,
        lens: binding.lens,
        ended: end.reason,
        evidence_seq: end.evidenceSeq,
        evidence_kind: end.evidenceKind,
        result_seq: accepted?.seq ?? null,
      },
    },
  });
  return true;
}

const REPORT_HOLD_HOURS = REPORT_COMMISSIONER_GRACE_MS / 3_600_000;

/** Why the job holding a report debt can no longer settle it (issue #642), or
 * null while it is unfinished. One primary-key read. */
function commissioningJobEnded(ledger: Pick<LedgerApi, 'getJob'>, jobId: string): string | null {
  const commissioning = ledger.getJob(jobId);
  if (commissioning === null) return `the commissioning job ${jobId} no longer exists`;
  return isJobTerminal(commissioning.status) ? `the commissioning job ${jobId} is ${commissioning.status}` : null;
}

/** Auto-supersede one delivered report whose target the ledger proves dead.
 * True when it was retired; false leaves the debt with whoever holds it. */
function retireDeadTargetReport(deps: Pick<DurableReconcileDeps, 'ledger'>, job: JobSummary | null): boolean {
  if (job === null || job.status !== 'delivered') return false;
  const source = deps.ledger.findJobByPrUrl(job.targetRef ?? '');
  if (source === null || source.id === job.id) return false; // unobservable target — the commissioner keeps the debt
  const reason = reportSupersedeReason(deps, job.targetSha ?? '', source);
  if (reason === null) return false;
  // `done` never closes over live directive control. Defer with one
  // durable note per distinct blocker set, not a refusal every pass.
  const held = deps.ledger.doneBlockers(job.id);
  if (held.length > 0) {
    const noted = deps.ledger.latestJobEvent(job.id, REPORT_SUPERSEDE_DEFERRED_EVENT)?.payload as { blockers?: unknown } | undefined;
    if (JSON.stringify(noted?.blockers) !== JSON.stringify(held)) {
      deps.ledger.appendCustomEvent({ kind: REPORT_SUPERSEDE_DEFERRED_EVENT, jobId: job.id, payload: { reason, blockers: held } });
    }
    return false;
  }
  deps.ledger.supersedeReportObligation({ jobId: job.id, reason });
  return true;
}

/** The durable supersede reason for a report's target, or null when the
 * ledger proves nothing: the target neither merged nor observably moved
 * past the reviewed sha. */
function reportSupersedeReason(
  deps: Pick<DurableReconcileDeps, 'ledger'>,
  targetSha: string,
  source: { readonly id: string; readonly status: string },
): string | null {
  if (source.status === 'merged' || deps.ledger.latestJobEvent(source.id, 'github.pr-merged') !== null) {
    return `target PR merged (${source.id}) — the findings can no longer apply`;
  }
  if (targetSha === '') return null;
  const states = deps.ledger.listJobEventsByKinds(source.id, ['github.branch-state'], { limit: 200 });
  const latest = states[0];
  if (latest === undefined) return null;
  const latestSha = eventSha(latest);
  if (latestSha === null || latestSha === targetSha) return null;
  // Ancestry from observations only: the reviewed sha must appear in an
  // earlier recorded state, so the move is proof of progress past it —
  // never a guess about unobserved history.
  const reviewedObserved = states.some((event, index) => index > 0 && eventSha(event) === targetSha);
  if (!reviewedObserved) return null;
  return `target head moved past the reviewed sha ${targetSha} → ${latestSha} (${source.id})`;
}

function eventSha(event: { readonly payload: unknown }): string | null {
  const payload = typeof event.payload === 'object' && event.payload !== null ? event.payload : {};
  const sha = (payload as { sha?: unknown }).sha;
  return typeof sha === 'string' && sha !== '' ? sha : null;
}

export interface DurableReconcileHookDeps extends DurableReconcileDeps {
  /** The in-memory review-intake reconsideration (wave) run alongside. The
   * wave handoff owns its own durable lifecycle (`job.review-handoff-*`
   * markers + boot `resumeQueuedHandoffs`); its asynchronous outcomes are
   * NOT claimed by this pass's health, which reports the durable
   * reconciliation only. */
  readonly wave?: { reconcilePendingHandoffs(): void };
  readonly budget?: DurableReconcileBudget;
}

/**
 * The production deterministic-pass hook (issue #163): the wave review
 * reconsideration plus the bounded durable reconciliation. Extracted as a
 * factory so the exact startup composition is exercised behaviorally by
 * tests with a real LedgerApi and driver — never by a source-text-only
 * alarm.
 */
/** Late-bound wave reconciliation binding (production composition seam):
 * the callback reads the live wave handle at every pass, so a
 * construction-order change (or a not-yet-assigned wave) can never freeze
 * a null. Extracted so the exact production binding is behaviorally
 * exercised by tests with a real queued WaveRunner. */
export function waveReconcileBinding(
  getWave: () => { reconcilePendingHandoffs(): void } | undefined,
): { reconcilePendingHandoffs(): void } {
  return { reconcilePendingHandoffs: () => getWave()?.reconcilePendingHandoffs() };
}

export interface ProductionDeterministicPassDeps {
  readonly ledger: LedgerApi;
  readonly notifications: FollowThroughNotifications;
  readonly log?: Log;
  /** Reads the live wave handle at each pass (late-bound). */
  readonly getWave: () => { reconcilePendingHandoffs(): void } | undefined;
  readonly directiveProgress?: { reconsider(): void };
  /** Canceled-request closeouts (#523): resumed after the reconsideration,
   * which skips the requests they own. */
  readonly closeout?: { resumePending(): unknown };
  readonly budget?: DurableReconcileBudget;
}

/**
 * The EXACT production Silas option assembly (issue #163 review): startup
 * builds the deterministic hook through this function, and the
 * deterministic-seam test drives it with a real queued WaveRunner — so a
 * disconnected wave getter fails behaviorally, never only a source regex.
 */
export function createProductionDeterministicPass(
  deps: ProductionDeterministicPassDeps,
): DeterministicPassHook {
  return createDurableReconcileHook({
    ledger: deps.ledger,
    notifications: deps.notifications,
    ...(deps.log !== undefined ? { log: deps.log } : {}),
    wave: { reconcilePendingHandoffs: () => { deps.getWave()?.reconcilePendingHandoffs(); deps.directiveProgress?.reconsider(); deps.closeout?.resumePending(); } },
    ...(deps.budget !== undefined ? { budget: deps.budget } : {}),
  });
}

export function createDurableReconcileHook(deps: DurableReconcileHookDeps): DeterministicPassHook {
  return () => {
    deps.wave?.reconcilePendingHandoffs();
    return reconcileDurableWork(deps, deps.budget ?? {});
  };
}
