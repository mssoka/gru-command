import { spawnSync } from 'node:child_process';
import type { EventRecord } from '../ledger/api.js';
import { LIVE_DIRECTIVE_STATES } from '../ledger/directives.js';
export type { GitLabConflictBinding } from '../ledger/directives.js';
import { isCommitId } from '../onboarding/proof-record.js';
import {
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  readGitLabConflictEvidence,
  type GitLabConflictEvidence,
} from '../review-inputs/ci-evidence.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from './gitlab-poll.js';
import { normalizedHost, originMismatch } from './perkins-review/gitlab-mr-read.js';
import { parseGitLabMrLink, repoRemote } from './review-path.js';
import type { ConflictingPrRow, DigestLedger, WorktreeListPort } from './silas-driver.js';

type ConflictLedger = Pick<DigestLedger,
  'getJob' | 'latestJobEvent' | 'listJobEventsByKinds' | 'hasJobEventWithPayloadValues' |
  'listPendingRebriefs' | 'listPendingDirectives' | 'hasOpenDirectiveRecoveryHold' | 'hasUnsettledVerificationRun'>;

/** Stable, single-line identity: query/fragment and other raw registration
 * text never enter a worker prompt or a durable request binding. */
export function canonicalGitLabMrUrl(url: string): string | null {
  const link = parseGitLabMrLink(url);
  if (link === null || link.kind !== 'supported' || link.iid <= 0) return null;
  const canonical = `https://${normalizedHost(link.host)}/${link.project.toLowerCase()}/-/merge_requests/${link.iid}`;
  return [...canonical].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 32 || code === 127;
  }) ? null : canonical;
}

export interface GitLabConflictRow extends ConflictingPrRow {
  readonly prUrl: string;
  readonly headSha: string;
  readonly gitlabEpisodeStartSeq: number;
}

/** The newest GitLab read is authoritative, including a failure or an
 * unusable/mismatched success. Never search backwards for a current offer. */
function newestRead(ledger: ConflictLedger, jobId: string): EventRecord | null {
  const observed = ledger.latestJobEvent(jobId, GITLAB_MR_OBSERVED_EVENT);
  const failed = ledger.latestJobEvent(jobId, GITLAB_MR_READ_FAILED_EVENT);
  return observed === null ? failed : failed === null || observed.seq > failed.seq ? observed : failed;
}

/** The single evidence and lane-ownership predicate used by the digest and
 * both conflict writers. It performs local Git/ledger/registry reads only,
 * never a provider probe. The owned request exemption applies only to its
 * own live directive at a post-intent boundary. */
export function currentGitLabConflict(input: {
  readonly ledger: ConflictLedger;
  readonly worktrees: WorktreeListPort | undefined;
  readonly jobId: string;
  readonly now: number;
  readonly ownedRequestId?: string;
}): GitLabConflictRow | null {
  const { ledger, jobId } = input;
  const job = ledger.getJob(jobId);
  if (job === null || job.prUrl === null ||
      (job.status !== 'working' && job.status !== 'delivered' && job.status !== 'in-review') ||
      (job.deliverable !== null && job.deliverable !== 'pr') ||
      ledger.listPendingRebriefs({ jobId }).length > 0 ||
      ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).some((row) => row.requestId !== input.ownedRequestId) ||
      ledger.hasOpenDirectiveRecoveryHold(jobId) || ledger.hasUnsettledVerificationRun(jobId)) return null;
  const link = parseGitLabMrLink(job.prUrl);
  const canonical = canonicalGitLabMrUrl(job.prUrl);
  if (link === null || link.kind !== 'supported' || canonical === null) return null;
  const lanes = input.worktrees?.listWorktrees({ jobId }).filter((candidate) => candidate.kind === 'job' && candidate.status === 'active') ?? [];
  if (lanes.length !== 1) return null;
  const lane = lanes[0]!;
  if (lane.branch === null || lane.branch.trim() === '' || originMismatch(link, repoRemote(lane.path)) !== null) return null;
  const branch = spawnSync('git', ['-C', lane.path, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
  if (branch.error !== undefined || branch.status !== 0 || branch.stdout.trim() !== lane.branch) return null;

  const matchesLane = (evidence: GitLabConflictEvidence): boolean =>
    normalizedHost(evidence.requestHost) === normalizedHost(link.host) &&
    evidence.requestProject.toLowerCase() === link.project.toLowerCase() && evidence.requestIid === link.iid &&
    normalizedHost(evidence.host) === normalizedHost(link.host) &&
    evidence.project.toLowerCase() === link.project.toLowerCase() && evidence.iid === link.iid && evidence.urlIid === link.iid &&
    evidence.state === 'opened' && isCommitId(evidence.headSha) && evidence.sourceBranch === lane.branch &&
    evidence.sourceProjectId !== null && evidence.targetProjectId !== null && evidence.sourceProjectId === evidence.targetProjectId;

  const newest = newestRead(ledger, jobId);
  if (newest === null || newest.kind !== GITLAB_MR_OBSERVED_EVENT) return null;
  const recordedAt = Date.parse(newest.ts);
  if (!Number.isFinite(recordedAt) || input.now - recordedAt > GITLAB_EVIDENCE_MAX_AGE_MS) return null;
  const current = readGitLabConflictEvidence(newest.payload);
  if (current === null || !matchesLane(current) || current.conflictProof !== 'conflict') return null;

  // Anchor to the first proved conflict of this MR/head episode. Neither a
  // refresh, an unknown/failure, a closed MR, nor an aged-out cursor starts
  // a new episode. Read the complete relevant history, not a newest-N tail.
  let first = newest;
  let beforeSeq: number | undefined;
  const pageSize = 256;
  history: for (;;) {
    const page = ledger.listJobEventsByKinds(jobId, [GITLAB_MR_OBSERVED_EVENT], {
      limit: pageSize, ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
    for (const event of page) {
      const evidence = readGitLabConflictEvidence(event.payload);
      if (evidence === null || !matchesLane(evidence)) continue;
      if (evidence.headSha === current.headSha) {
        if (evidence.conflictProof === 'clean') break history;
        if (evidence.conflictProof === 'conflict') first = event;
      } else if (evidence.conflictProof === 'conflict') {
        break history;
      }
    }
    const last = page[page.length - 1];
    if (page.length < pageSize || last === undefined) break;
    beforeSeq = last.seq;
  }
  if (ledger.hasJobEventWithPayloadValues(jobId, ['silas.directive-sent'], [
    { key: 'blocker_fingerprint', value: `pr-conflict:${current.headSha}` },
    { key: 'conflict_pr_url', value: canonical },
    { key: 'conflict_episode_start_seq', value: String(first.seq) },
  ], first.seq)) return null;
  return {
    jobId, repo: job.repo, branch: lane.branch, prNumber: link.iid, prUrl: canonical,
    headSha: current.headSha, firstSeenAt: first.ts, gitlabEpisodeStartSeq: first.seq,
  };
}
