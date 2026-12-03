import type { EventRecord } from '../ledger/api.js';
import { LIVE_DIRECTIVE_STATES } from '../ledger/directives.js';
import {
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  readGitLabMrObservation,
  type GitLabMrObservation,
} from '../review-inputs/ci-evidence.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from './gitlab-poll.js';
import { normalizedHost } from './perkins-review/gitlab-mr-read.js';
import { parseGitLabMrLink } from './review-path.js';
import type { ConflictingPrRow, DigestLedger, WorktreeListPort } from './silas-driver.js';

type ConflictLedger = Pick<DigestLedger,
  'getJob' | 'latestJobEvent' | 'listJobEventsByKinds' | 'hasJobEventWithPayloadValues' |
  'listPendingRebriefs' | 'listPendingDirectives' | 'hasOpenDirectiveRecoveryHold' | 'hasUnsettledVerificationRun'>;

/** The newest GitLab read is authoritative, including a failure or an
 * unusable/mismatched success. Never search backwards for a current offer. */
function newestRead(ledger: ConflictLedger, jobId: string): EventRecord | null {
  const observed = ledger.latestJobEvent(jobId, GITLAB_MR_OBSERVED_EVENT);
  const failed = ledger.latestJobEvent(jobId, GITLAB_MR_READ_FAILED_EVENT);
  return observed === null ? failed : failed === null || observed.seq > failed.seq ? observed : failed;
}

/** The CI renderer sanitizes strings for display. That must not change the
 * head identity later used as the writer's exact fingerprint. */
function hasExactHead(event: EventRecord, observation: GitLabMrObservation): boolean {
  const payload = event.payload;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload) &&
    (payload as Record<string, unknown>)['head_sha'] === observation.headSha && observation.headSha.trim() !== '';
}

/** The single evidence and lane-ownership predicate used by the digest and
 * both conflict writers. It performs only ledger/registry reads, no probe.
 * Null means no actionable current offer, not a claim that the MR is clean. */
export function currentGitLabConflict(input: {
  readonly ledger: ConflictLedger;
  readonly worktrees: WorktreeListPort | undefined;
  readonly jobId: string;
  readonly now: number;
}): ConflictingPrRow | null {
  const { ledger, jobId } = input;
  const job = ledger.getJob(jobId);
  if (job === null || job.prUrl === null ||
      (job.status !== 'working' && job.status !== 'delivered' && job.status !== 'in-review') ||
      (job.deliverable !== null && job.deliverable !== 'pr') ||
      ledger.listPendingRebriefs({ jobId }).length > 0 ||
      ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).length > 0 ||
      ledger.hasOpenDirectiveRecoveryHold(jobId) || ledger.hasUnsettledVerificationRun(jobId)) return null;
  const link = parseGitLabMrLink(job.prUrl);
  if (link === null || link.kind !== 'supported') return null;
  const lane = input.worktrees?.listWorktrees({ jobId }).find((candidate) => candidate.kind === 'job' && candidate.status === 'active');
  if (lane === undefined || lane.branch === null || lane.branch.trim() === '') return null;

  const matchesLane = (observation: GitLabMrObservation): boolean =>
    normalizedHost(observation.host) === normalizedHost(link.host) &&
    observation.project.toLowerCase() === link.project.toLowerCase() && observation.iid === link.iid &&
    observation.urlIid === link.iid && observation.state === 'opened' && observation.sourceBranch === lane.branch &&
    observation.sourceProjectId !== null && observation.targetProjectId !== null &&
    observation.sourceProjectId === observation.targetProjectId;

  const newest = newestRead(ledger, jobId);
  if (newest === null || newest.kind !== GITLAB_MR_OBSERVED_EVENT) return null;
  const recordedAt = Date.parse(newest.ts);
  if (!Number.isFinite(recordedAt) || input.now - recordedAt > GITLAB_EVIDENCE_MAX_AGE_MS) return null;
  const current = readGitLabMrObservation(newest.payload);
  if (current === null || !hasExactHead(newest, current) || !matchesLane(current) || current.conflictProof !== 'conflict' ||
      current.mergeable !== 'not-clean') return null;

  // The current episode is anchored to the FIRST proved conflict, not to a
  // CI-only change, poll refresh, temporary failure or unknown provenance.
  // Only a positively clean matched read at this head, or a proved conflict
  // on a different head, separates episodes. Read all relevant history with
  // an exclusive cursor; no busy newest-N tail may forget an admission.
  let first = newest;
  let beforeSeq: number | undefined;
  const pageSize = 256;
  history: for (;;) {
    const page = ledger.listJobEventsByKinds(jobId, [GITLAB_MR_OBSERVED_EVENT], {
      limit: pageSize, ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
    for (const event of page) {
      const observation = readGitLabMrObservation(event.payload);
      if (observation === null || !hasExactHead(event, observation) || !matchesLane(observation)) continue;
      if (observation.headSha === current.headSha) {
        if (observation.conflictProof === 'clean' && observation.mergeable === 'clean') break history;
        if (observation.conflictProof === 'conflict' && observation.mergeable === 'not-clean') first = event;
      } else if (observation.conflictProof === 'conflict' && observation.mergeable === 'not-clean') {
        break history;
      }
    }
    const last = page[page.length - 1];
    if (page.length < pageSize || last === undefined) break;
    beforeSeq = last.seq;
  }
  if (ledger.hasJobEventWithPayloadValues(jobId, ['silas.directive-sent'],
    [{ key: 'blocker_fingerprint', value: `pr-conflict:${current.headSha}` }], first.seq)) return null;
  return {
    jobId,
    repo: job.repo,
    branch: lane.branch,
    prNumber: link.iid,
    prUrl: job.prUrl,
    headSha: current.headSha,
    firstSeenAt: first.ts,
  };
}
