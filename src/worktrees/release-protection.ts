import { existsSync } from 'node:fs';
import type { LedgerApi } from '../ledger/api.js';
import type { DecisionRecord } from '../ledger/decision-memory.js';
import { isJobTerminal } from '../ledger/states.js';

/** Named refusal at the coordinated release boundary. */
export class DurableSweepAckHoldError extends Error {
  constructor(readonly decisionId: string) {
    super(`an active decision (${decisionId}) indefinitely holds the job's lane release`);
    this.name = 'DurableSweepAckHoldError';
  }
}

/**
 * A release-specific preservation promise, independent of the trigger's
 * newest-decision coverage. A later monitoring decision can re-open a
 * signal without clearing an earlier no-recheck hold on the job's own lane.
 * Only explicit clearance ends that hold on the same terminal status basis.
 *
 * Fetch the actual job at every guard; a planner/caller's status is not
 * authority. Other eligibility guards refuse missing or non-terminal jobs.
 * The selective ledger query searches the whole active subject history,
 * rather than repeatedly sorting and materializing bounded listing pages.
 */
export function durableSweepAckHold(
  ledger: Pick<LedgerApi, 'getJob' | 'findDurableSweepAckDecision'>,
  jobId: string,
): DecisionRecord | null {
  const job = ledger.getJob(jobId);
  if (job === null || !isJobTerminal(job.status)) return null;
  return ledger.findDurableSweepAckDecision({ subject: `job:${job.id}`, basis: `status:${job.status}` });
}

/**
 * The same promise as it applies to an unattended release of one lane:
 * authoritative while the lane's tree stands. Once the tree is gone, a
 * release can only reconcile the completed removal (the manager never starts
 * a removal for a missing tree), so the hold does not block that
 * reconciliation. A hold recorded after removal started must not leave a
 * nonexistent active lane forever.
 */
export function durableSweepAckHoldWhileTreeStands(
  ledger: Pick<LedgerApi, 'getJob' | 'findDurableSweepAckDecision'>,
  jobId: string,
  treePath: string,
): DecisionRecord | null {
  if (!laneTreeStands(treePath)) return null;
  return durableSweepAckHold(ledger, jobId);
}

/** Whether the lane's checkout tree still stands. Unattended sweep-ack
 * guards (the durable predicate and the generic newest-decision coverage
 * query) are authoritative only while it does; a missing tree can only be
 * reconciled, never removed. */
export function laneTreeStands(treePath: string): boolean {
  return existsSync(treePath);
}
