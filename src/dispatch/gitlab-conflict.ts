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

/** A request already accepted for a proved conflict, re-checked before its
 * prompt. */
export interface AcceptedGitLabConflict {
  /** Its own live directive does not fence it. */
  readonly requestId: string;
  /** The head its `pr-conflict:<sha>` fingerprint names. */
  readonly headSha: string;
}

/** The current row, or the specific fact that withholds it. The digest only
 * needs the row; a writer names the fact in its refusal. */
export type GitLabConflictAssessment =
  | { readonly row: GitLabConflictRow; readonly withheld: null }
  | { readonly row: null; readonly withheld: string };

const PAGE_SIZE = 256;

/** The newest GitLab read is authoritative, including a failure or an
 * unusable/mismatched success. Never search backwards for a current offer. */
function newestRead(ledger: ConflictLedger, jobId: string): EventRecord | null {
  const observed = ledger.latestJobEvent(jobId, GITLAB_MR_OBSERVED_EVENT);
  const failed = ledger.latestJobEvent(jobId, GITLAB_MR_READ_FAILED_EVENT);
  return observed === null ? failed : failed === null || observed.seq > failed.seq ? observed : failed;
}

/** Every recorded GitLab observation of the job, newest first: the complete
 * relevant history, not a newest-N tail. */
function* observationsNewestFirst(ledger: ConflictLedger, jobId: string): Generator<EventRecord> {
  let beforeSeq: number | undefined;
  for (;;) {
    const page = ledger.listJobEventsByKinds(jobId, [GITLAB_MR_OBSERVED_EVENT], {
      limit: PAGE_SIZE, ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
    yield* page;
    const last = page[page.length - 1];
    if (page.length < PAGE_SIZE || last === undefined) return;
    beforeSeq = last.seq;
  }
}

/** Why a read is not about the lane's registered, open, same-project MR on
 * its own branch, or null when it is. Provider text is never echoed. */
function laneMismatch(
  evidence: GitLabConflictEvidence,
  link: { readonly host: string; readonly project: string; readonly iid: number },
  branch: string,
): string | null {
  const host = normalizedHost(link.host);
  const project = link.project.toLowerCase();
  if (normalizedHost(evidence.requestHost) !== host || evidence.requestProject.toLowerCase() !== project || evidence.requestIid !== link.iid) {
    return 'was a request for a different MR than the registered one';
  }
  if (normalizedHost(evidence.host) !== host || evidence.project.toLowerCase() !== project || evidence.iid !== link.iid || evidence.urlIid !== link.iid) {
    return 'was answered for a different MR than the one requested';
  }
  if (evidence.state !== 'opened') {
    return `shows the MR ${evidence.state === 'closed' || evidence.state === 'merged' || evidence.state === 'locked' ? evidence.state : 'not open'}`;
  }
  if (!isCommitId(evidence.headSha)) return 'carries no valid head SHA';
  if (evidence.sourceBranch !== branch) return "names a source branch other than the lane's branch";
  if (evidence.sourceProjectId === null || evidence.targetProjectId === null) return 'lacks the source or target project id';
  if (evidence.sourceProjectId !== evidence.targetProjectId) return 'shows a fork MR (its source project is not its target project)';
  return null;
}

function proofProblem(proof: GitLabConflictEvidence['conflictProof']): string | null {
  if (proof === 'conflict') return null;
  return proof === 'clean' ? 'proves the MR has no conflict' : 'proves neither a conflict nor a clean merge';
}

/** The single evidence and lane-ownership predicate used by the digest and
 * both conflict writers. It performs local Git/ledger/registry reads only,
 * never a provider probe.
 *
 * Without `accepted` (the digest and a fresh intent) the newest GitLab read
 * must be a fresh proved conflict. With `accepted` (an accepted request's
 * own pre-prompt re-check) only contrary proof withholds: GitLab rechecks an
 * open MR after every push to its base, so a failed read or an otherwise
 * matching same-head read that proves neither a conflict nor a clean merge
 * is skipped, and the newest decisive read must still be a conflict on the
 * accepted head.
 * That read is not aged out: age is not contrary proof. */
export function assessGitLabConflict(input: {
  readonly ledger: ConflictLedger;
  readonly worktrees: WorktreeListPort | undefined;
  readonly jobId: string;
  readonly now: number;
  readonly accepted?: AcceptedGitLabConflict;
}): GitLabConflictAssessment {
  const { ledger, jobId, accepted } = input;
  const withheld = (reason: string): GitLabConflictAssessment => ({ row: null, withheld: reason });
  const job = ledger.getJob(jobId);
  if (job === null) return withheld(`job "${jobId}" not found`);
  if (job.status !== 'working' && job.status !== 'delivered' && job.status !== 'in-review') {
    return withheld(`job "${jobId}" is ${job.status}, not a live PR-owing lane`);
  }
  if (job.deliverable !== null && job.deliverable !== 'pr') return withheld(`job "${jobId}" delivers ${job.deliverable}, not a PR`);
  if (job.prUrl === null) return withheld(`job "${jobId}" has no registered change link`);
  if (ledger.listPendingRebriefs({ jobId }).length > 0) return withheld('a re-brief request is unresolved on this lane');
  const live = ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES }).find((row) => row.requestId !== accepted?.requestId);
  if (live !== undefined) return withheld(`live directive ${live.requestId} (${live.state}) owns this lane`);
  if (ledger.hasOpenDirectiveRecoveryHold(jobId)) return withheld('an open directive-recovery hold owns this lane');
  if (ledger.hasUnsettledVerificationRun(jobId)) return withheld('a verification run is in flight on this lane');
  const link = parseGitLabMrLink(job.prUrl);
  const canonical = canonicalGitLabMrUrl(job.prUrl);
  if (link === null || link.kind !== 'supported' || canonical === null) {
    return withheld(`job "${jobId}" is not registered to a supported GitLab MR link`);
  }
  const lanes = input.worktrees?.listWorktrees({ jobId }).filter((candidate) => candidate.kind === 'job' && candidate.status === 'active') ?? [];
  if (lanes.length !== 1) return withheld(`job "${jobId}" has ${lanes.length} active implementing worktrees, not exactly one`);
  const lane = lanes[0]!;
  const branch = lane.branch;
  if (branch === null || branch.trim() === '') return withheld("the lane's implementing worktree has no branch");
  const mismatch = (evidence: GitLabConflictEvidence): string | null => laneMismatch(evidence, link, branch);

  // Ledger reads decide first (the evidence, the episode and its receipt),
  // so a lane without an open, undirected proved conflict spawns no git
  // process.
  let current: { readonly event: EventRecord; readonly evidence: GitLabConflictEvidence };
  if (accepted === undefined) {
    const newest = newestRead(ledger, jobId);
    if (newest === null) return withheld(`no GitLab read of ${canonical} is recorded yet`);
    if (newest.kind !== GITLAB_MR_OBSERVED_EVENT) return withheld(`the newest GitLab read of ${canonical} failed`);
    const recordedAt = Date.parse(newest.ts);
    if (!Number.isFinite(recordedAt) || input.now - recordedAt > GITLAB_EVIDENCE_MAX_AGE_MS) {
      return withheld(`the newest GitLab read of ${canonical} is older than ${GITLAB_EVIDENCE_MAX_AGE_MS / 3_600_000} h`);
    }
    const evidence = readGitLabConflictEvidence(newest.payload);
    if (evidence === null) return withheld(`the newest GitLab read of ${canonical} lacks the recorded request identity`);
    const problem = mismatch(evidence) ?? proofProblem(evidence.conflictProof);
    if (problem !== null) return withheld(`the newest GitLab read of ${canonical} ${problem}`);
    current = { event: newest, evidence };
  } else {
    let decisive: { readonly event: EventRecord; readonly evidence: GitLabConflictEvidence | null } | null = null;
    for (const event of observationsNewestFirst(ledger, jobId)) {
      const evidence = readGitLabConflictEvidence(event.payload);
      if (evidence !== null && evidence.conflictProof === 'unknown' && evidence.headSha === accepted.headSha && mismatch(evidence) === null) continue;
      decisive = { event, evidence };
      break;
    }
    if (decisive === null) return withheld(`no decisive GitLab read of ${canonical} is recorded`);
    const { event, evidence } = decisive;
    if (evidence === null) return withheld(`the newest decisive GitLab read of ${canonical} lacks the recorded request identity`);
    const problem = mismatch(evidence) ??
      (evidence.headSha !== accepted.headSha ? `shows head ${evidence.headSha.slice(0, 12)}, not the accepted head ${accepted.headSha.slice(0, 12)}` : null) ??
      proofProblem(evidence.conflictProof);
    if (problem !== null) return withheld(`the newest decisive GitLab read of ${canonical} ${problem}`);
    current = { event, evidence };
  }

  // Anchor to the first proved conflict of this MR/head episode. Neither a
  // refresh, an unknown/failure, a closed MR, nor an aged-out cursor starts
  // a new episode; a positively clean read of this head or any matched read
  // of another head ends it.
  let first = current.event;
  for (const event of observationsNewestFirst(ledger, jobId)) {
    const evidence = readGitLabConflictEvidence(event.payload);
    if (evidence === null || mismatch(evidence) !== null) continue;
    if (evidence.headSha !== current.evidence.headSha || evidence.conflictProof === 'clean') break;
    if (evidence.conflictProof === 'conflict') first = event;
  }
  if (ledger.hasJobEventWithPayloadValues(jobId, ['silas.directive-sent'], [
    { key: 'blocker_fingerprint', value: `pr-conflict:${current.evidence.headSha}` },
    { key: 'conflict_pr_url', value: canonical },
    { key: 'conflict_episode_start_seq', value: String(first.seq) },
  ], first.seq)) {
    return withheld(`a conflict-integration directive was already sent for this conflict episode of ${canonical}`);
  }

  // Only now the lane's own Git: origin and checked-out branch.
  if (originMismatch(link, repoRemote(lane.path)) !== null) {
    return withheld(`the implementing worktree's origin is not ${normalizedHost(link.host)}/${link.project}`);
  }
  const checkout = spawnSync('git', ['-C', lane.path, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', timeout: 10_000 });
  if (checkout.error !== undefined || checkout.status !== 0 || checkout.stdout.trim() !== branch) {
    return withheld("the implementing worktree is not checked out on the lane's branch");
  }
  return {
    row: {
      jobId, repo: job.repo, branch, prNumber: link.iid, prUrl: canonical,
      headSha: current.evidence.headSha, firstSeenAt: first.ts, gitlabEpisodeStartSeq: first.seq,
    },
    withheld: null,
  };
}

/** The digest's view: the current row or nothing. */
export function currentGitLabConflict(input: {
  readonly ledger: ConflictLedger;
  readonly worktrees: WorktreeListPort | undefined;
  readonly jobId: string;
  readonly now: number;
}): GitLabConflictRow | null {
  return assessGitLabConflict(input).row;
}
