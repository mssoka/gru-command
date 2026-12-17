import type { BusEvent, EventBus } from '../events/bus.js';
import type { LedgerApi } from '../ledger/api.js';
import { conflictLeftAsIs, describePlanAnswer, type PlanQuestion } from '../ledger/plans.js';
import type { LogLevel } from '../logger.js';
import { planBuildCapture } from './build-slice.js';
import { partLabel, type PlanConflictAnswer, type PlanConflictReport } from './plan-conflict.js';

/**
 * Resume a held plan-conflict heist (#693 phase 6, docs/PLAN-ROOM.md "When
 * the work and the plan disagree" and "After the answer"): when the owner
 * keeps the plan as it is, or Margo answers the report from the plan, the
 * held minion is sent one directive in GC's words and continues in its
 * worktree. A change the owner chose is carried by the approved version and
 * its amendment instead; this module only sends the directives whose
 * decision is already carried out.
 *
 * A directive is a durable request (`LedgerApi.beginDirectiveIntent`) in the
 * existing #640 machinery: `main.ts` runs it through
 * `executeAcceptedDirective`, which resumes the live minion or its recorded
 * session in the job's worktree on Claude Code and Pi alike.
 */

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export const CONFLICT_LEAVE_DIRECTIVE_WORDS = 'The owner keeps the plan as it is: build';

/** The directive a held minion gets for a decision already carried out, or
 * null while the card still waits or a change still needs the plan and an
 * approval. `leave`: the owner keeps the plan as it is, with Margo's reason
 * quoted and the owner's note (for this work only). `plan-answer`: Margo
 * found the plan answers the report already. */
export function buildConflictResumeDirective(input: {
  readonly card: PlanQuestion | null;
  readonly planAnswer: PlanConflictAnswer | null;
  readonly report: PlanConflictReport;
  readonly label: string;
  readonly approvedChange?: boolean;
}): { readonly kind: 'leave' | 'plan-answer' | 'change'; readonly directive: string } | null {
  const { card, planAnswer, label } = input;
  if (planAnswer !== null) {
    return {
      kind: 'plan-answer',
      directive: `Margo found that the plan answers this: "${planAnswer.quote}" (${planAnswer.part}). ${planAnswer.words}\nBuild that part as the plan says, then end your turn.`,
    };
  }
  if (card === null) return null;
  if (card.status === 'answered' && conflictLeftAsIs(card.card, card.answer)) {
    const reason = card.card.recommendation ?? card.card.conflict?.turnedOut ?? null;
    const lines = [
      `${CONFLICT_LEAVE_DIRECTIVE_WORDS} ${label} as the plan says.`,
      ...(reason === null ? [] : [`Margo's reason: “${reason}”`]),
      ...(card.note === null ? [] : [`The owner's note, for this work only: “${card.note}”`]),
      'Build the rest of the heist, then end your turn.',
    ];
    return { kind: 'leave', directive: lines.join('\n') };
  }
  if (card.status === 'answered' && input.approvedChange === true) {
    const said = card.answer === null ? '' : describePlanAnswer(card.card, card.answer);
    const lines = [
      `The owner answered the conflict about ${label}: ${said}`,
      ...(card.note === null ? [] : [`The owner's note, for this work only: “${card.note}”`]),
      'Build the plan as it now reads; the approved change is in your contract. Then end your turn.',
    ];
    return { kind: 'change', directive: lines.join('\n') };
  }
  return null;
}

export interface ConflictResumerLedger {
  getPlanView: LedgerApi['getPlanView'];
  listPlanConflictReports: LedgerApi['listPlanConflictReports'];
  listPlanConflictAnswers: LedgerApi['listPlanConflictAnswers'];
  listPlanBuildAmendments: LedgerApi['listPlanBuildAmendments'];
  planBuildSource: LedgerApi['planBuildSource'];
  listPlansInPlanning: LedgerApi['listPlansInPlanning'];
  getJob: LedgerApi['getJob'];
  planConflictHeld(jobId: string): boolean;
  beginDirectiveIntent: LedgerApi['beginDirectiveIntent'];
  getDirective: LedgerApi['getDirective'];
  failDirective: LedgerApi['failDirective'];
  resumePlanConflictJob: LedgerApi['resumePlanConflictJob'];
  holdPlanConflictJob: LedgerApi['holdPlanConflictJob'];
}

export interface ConflictResumerOptions {
  readonly ledger: ConflictResumerLedger;
  readonly bus: Pick<EventBus, 'subscribe'>;
  /** Run the directive request in the existing #640 machinery: true when it
   * was admitted and executed (main: executeAcceptedDirective). */
  readonly run: (input: { readonly jobId: string; readonly requestId: string; readonly directive: string }) => Promise<void>;
  readonly log?: Log;
}

export interface ConflictResumer {
  /** Try to resume the held jobs of one conflict now. `approvedChange` is
   * true when an approval just carried the owner's change to the held job. */
  resume(planId: string, key: string, approvedChange?: boolean): Promise<void>;
  /** Resume any held jobs whose conflict decision is ready (boot). */
  resumeHeld(): Promise<void>;
  idle(): Promise<void>;
  dispose(): void;
}

export function createConflictResumer(options: ConflictResumerOptions): ConflictResumer {
  const { ledger } = options;
  const log: Log = options.log ?? (() => {});
  const queue: { readonly planId: string; readonly key: string; readonly approvedChange: boolean }[] = [];
  let running = false;
  let disposed = false;
  const waiters: (() => void)[] = [];

  function schedule(planId: string, key: string, approvedChange = false): void {
    if (disposed) return;
    if (!queue.some((item) => item.planId === planId && item.key === key && item.approvedChange === approvedChange)) {
      queue.push({ planId, key, approvedChange });
    }
    void pump();
  }

  async function pump(): Promise<void> {
    if (running || disposed) return;
    const item = queue.shift();
    if (item === undefined) {
      for (const done of waiters.splice(0)) done();
      return;
    }
    running = true;
    try {
      await resumeKey(item.planId, item.key, item.approvedChange);
    } catch (error) {
      log('error', 'plan conflict resume failed inside GC', { plan_id: item.planId, key: item.key, error: String(error) });
    }
    running = false;
    void pump();
  }

  function reportOf(planId: string, key: string, jobId: string): PlanConflictReport | null {
    return ledger.listPlanConflictReports(planId).filter((report) => report.key === key && report.jobId === jobId).at(-1) ?? null;
  }

  function labelOf(planId: string, report: PlanConflictReport): string {
    const snapshot = planBuildCapture(ledger.planBuildSource(planId, report.revision)).snapshots.find((part) => part.id === report.part);
    return snapshot === undefined ? report.part : partLabel(snapshot);
  }

  async function resumeKey(planId: string, key: string, approvedChange: boolean): Promise<void> {
    const view = ledger.getPlanView(planId);
    const card = view.questions.find((question) => question.key === key) ?? null;
    const planAnswer = ledger.listPlanConflictAnswers(planId).filter((answer) => answer.key === key).at(-1) ?? null;
    const reports = ledger.listPlanConflictReports(planId).filter((report) => report.key === key);
    const jobIds = [...new Set(reports.map((report) => report.jobId))];
    for (const jobId of jobIds) {
      if (disposed) return;
      const job = ledger.getJob(jobId);
      if (job === null || job.status === 'merged' || job.status === 'done' || job.status === 'binned') continue;
      if (!ledger.planConflictHeld(jobId)) continue;
      const report = reportOf(planId, key, jobId);
      if (report === null) continue;
      const amended = approvedChange || ledger.listPlanBuildAmendments(planId).some((amendment) => amendment.conflictKey === key && amendment.entryId === jobId);
      const directive = buildConflictResumeDirective({
        card, report, label: labelOf(planId, report),
        planAnswer: card?.status === 'withdrawn' ? planAnswer : null,
        approvedChange: amended,
      });
      if (directive === null) continue;
      const requestId = `plan-conflict:${planId}:${key}:${jobId}`;
      const existing = ledger.getDirective(requestId);
      if (existing !== null) {
        log('info', 'plan conflict resume already requested', { plan_id: planId, key, job: jobId, request: requestId, state: existing.state });
        continue;
      }
      const begun = ledger.beginDirectiveIntent({ jobId, directive: directive.directive, holder: 'plan-conflict', requestId });
      if (!begun.created) continue;
      const resumed = ledger.resumePlanConflictJob(jobId, key);
      if (resumed === null) {
        ledger.failDirective({ requestId, reason: 'job was no longer held for its plan conflict when the resume began' });
        continue;
      }
      log('info', 'plan conflict resume began', { plan_id: planId, key, job: jobId, request: requestId, kind: directive.kind });
      try {
        await options.run({ jobId, requestId, directive: directive.directive });
      } catch (error) {
        log('error', 'plan conflict resume turn threw', { plan_id: planId, key, job: jobId, request: requestId, error: String(error) });
      }
      const after = ledger.getDirective(requestId);
      if (after?.state === 'failed') {
        ledger.holdPlanConflictJob(jobId);
        log('warn', 'plan conflict resume directive failed; the job is held again', { plan_id: planId, key, job: jobId, request: requestId, reason: after.failReason });
      }
    }
  }

  const unsubscribe = options.bus.subscribe((event: BusEvent) => {
    const payload = (event.payload ?? {}) as { planId?: unknown; key?: unknown; conflictKey?: unknown; leave?: unknown; jobs?: unknown };
    if (typeof payload.planId !== 'string' || typeof payload.key !== 'string') return;
    if (event.kind === 'plan.conflict-decided') {
      if (payload.leave === true) {
        const jobs = Array.isArray(payload.jobs) ? payload.jobs.filter((job): job is string => typeof job === 'string') : [];
        for (const jobId of jobs) {
          if (ledger.planConflictHeld(jobId)) schedule(payload.planId, payload.key);
        }
      }
      return;
    }
    if (event.kind === 'plan.conflict-answered' || event.kind === 'plan.conflict-held' || event.kind === 'plan.build-amended') {
      const key = typeof payload.conflictKey === 'string' ? payload.conflictKey : payload.key;
      if (event.kind === 'plan.conflict-held' && typeof payload.planId === 'string' && !ledger.getPlanView(payload.planId).questions.some((question) => question.key === key && (question.status === 'answered' || question.status === 'withdrawn'))) return;
      schedule(payload.planId, key, event.kind === 'plan.build-amended');
    }
  });

  return {
    async resume(planId, key, approvedChange = false): Promise<void> {
      schedule(planId, key, approvedChange);
      await this.idle();
    },
    async resumeHeld(): Promise<void> {
      for (const plan of ledger.listPlansInPlanning()) {
        const reports = ledger.listPlanConflictReports(plan.id);
        for (const key of new Set(reports.map((report) => report.key))) schedule(plan.id, key);
      }
      await this.idle();
    },
    idle(): Promise<void> {
      if (disposed || (!running && queue.length === 0)) return Promise.resolve();
      return new Promise((resolve) => { waiters.push(resolve); });
    },
    dispose(): void {
      disposed = true;
      queue.length = 0;
      unsubscribe();
      for (const done of waiters.splice(0)) done();
    },
  };
}
