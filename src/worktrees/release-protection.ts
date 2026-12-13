import type { LedgerApi } from '../ledger/api.js';
import type { DecisionRecord } from '../ledger/decision-memory.js';
import { isJobTerminal } from '../ledger/states.js';

/**
 * A release-specific preservation promise, independent of the trigger's
 * newest-decision coverage. A later monitoring decision can re-open a
 * signal without clearing an earlier no-recheck hold on the job's own lane.
 * Only explicit clearance ends that hold on the same terminal status basis.
 *
 * Fetch the actual job at every guard; a planner/caller's status is not
 * authority. Other eligibility guards refuse missing or non-terminal jobs.
 * Walk every active page: listDecisions is intentionally bounded, but an old
 * preservation promise must not disappear behind a busy decision history.
 */
export function durableSweepAckHold(
  ledger: Pick<LedgerApi, 'getJob' | 'listDecisions'>,
  jobId: string,
): DecisionRecord | null {
  const job = ledger.getJob(jobId);
  if (job === null || !isJobTerminal(job.status)) return null;
  const basis = `status:${job.status}`;
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const page = ledger.listDecisions({ subject: `job:${job.id}`, activeOnly: true, limit: pageSize, offset });
    const hold = page.find((row) => row.decision === 'hold' && row.recheckAt === null &&
      row.covers.includes('sweep-ack') && (row.basisFingerprint === null || row.basisFingerprint === basis));
    if (hold !== undefined) return hold;
    if (page.length < pageSize) return null;
  }
}
