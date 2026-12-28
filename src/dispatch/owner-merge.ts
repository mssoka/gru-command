import { ownerReadyStanding, type OwnerReadyLedger } from '../board/owner-actions.js';
import type { LedgerApi } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import {
  autoMergeHasHead,
  ownerMergeAsked,
  OWNER_MERGE_MERGED_EVENT,
  OWNER_MERGE_REFUSED_EVENT,
  OWNER_MERGE_REQUESTED_EVENT,
} from './auto-merge.js';
import { ghHttpStatus, ghRateLimited, parseGitHubPrUrl, repoFullName, type GhApiPort, type GhMergePort, type GhMergeResult, type GhPull } from './github-poll.js';
import { githubSentence } from './reviewed-merge.js';
import { LANE_BASE_BRANCH_EVENT } from './worktree-port.js';

/**
 * The owner's MERGE button on a FOR YOU ready row: merges one GitHub pull
 * request because the owner pressed it, so they need not open it first.
 *
 * It offers no more than the row does. The same readiness gate is asked
 * again when the button is pressed, GitHub is then read once, and the merge
 * request names the head the row showed, so GitHub refuses it if a push
 * landed in between. The job reaches `merged` through the signal poll, as
 * for a merge made on GitHub.
 */

export type OwnerMergeRefusalCode = 'not_found' | 'not_ready' | 'in_progress' | 'already_merged' | 'github_refused';

/** The pull request was not merged; the message is what the owner reads. */
export class OwnerMergeRefusal extends Error {
  constructor(readonly code: OwnerMergeRefusalCode, message: string) {
    super(message);
    this.name = 'OwnerMergeRefusal';
  }
}

/** GitHub could not be read, or never answered the merge request; the
 * message says which, and is what the owner reads. */
export class OwnerMergeFailed extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'OwnerMergeFailed';
  }
}

export interface OwnerMergeResult {
  readonly merged: true;
  readonly number: number;
  readonly url: string;
}

export type OwnerMergeLedger = OwnerReadyLedger & Pick<LedgerApi, 'getJob' | 'listRounds' | 'listWorktrees' | 'latestJobEventByPayloadField' | 'appendCustomEvent'>;

export interface OwnerMergerOptions {
  readonly ledger: OwnerMergeLedger;
  readonly host: Pick<GhApiPort, 'getPull'> & Pick<GhMergePort, 'mergePull'>;
  readonly now?: () => number;
  readonly log?: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}

export class OwnerMerger {
  private readonly merging = new Set<string>();

  constructor(private readonly options: OwnerMergerOptions) {}

  /** Merge the job's pull request at `sha`, the head its ready row showed. */
  async merge(jobId: string, sha: string): Promise<OwnerMergeResult> {
    if (this.merging.has(jobId)) throw new OwnerMergeRefusal('in_progress', 'GC is already asking GitHub to merge this pull request.');
    this.merging.add(jobId);
    try {
      return await this.mergeOnce(jobId, sha);
    } finally {
      this.merging.delete(jobId);
    }
  }

  private async mergeOnce(jobId: string, sha: string): Promise<OwnerMergeResult> {
    const { ledger, host } = this.options;
    const prUrl = this.requireReady(jobId, sha);
    const link = parseGitHubPrUrl(prUrl);
    if (link === null) throw new OwnerMergeRefusal('not_ready', 'GC merges only GitHub pull requests from here. Open it to merge it.');
    const repo = { host: link.host, owner: link.owner, repo: link.repo };
    let pull: GhPull;
    try {
      pull = await host.getPull({ repo, number: link.number });
    } catch (error) {
      throw new OwnerMergeFailed('GC could not read the pull request on GitHub, so it did not ask for the merge. Try again, or open the PR.', error);
    }
    this.requireMergeable(jobId, pull, sha);
    // The ledger may have moved while GitHub answered. From here to the
    // record of the request nothing awaits.
    this.requireReady(jobId, sha);
    const head = sha.toLowerCase();
    const identity = { head, pr: link.number, url: prUrl, repo: repoFullName(repo), host: repo.host };
    // An earlier press GitHub never answered may still go through.
    const unanswered = ownerMergeAsked(ledger, jobId, head);
    ledger.appendCustomEvent({ kind: OWNER_MERGE_REQUESTED_EVENT, jobId, payload: identity });
    const refuse = (said: string | null, busy = false): OwnerMergeRefusal | OwnerMergeFailed => {
      const quoted = said === null ? '' : ` GitHub said: "${said}".`;
      if (unanswered) {
        return new OwnerMergeFailed(`GitHub did not take this press, but an earlier one may have gone through.${quoted} Open the PR to check.`, said);
      }
      ledger.appendCustomEvent({ kind: OWNER_MERGE_REFUSED_EVENT, jobId, payload: { ...identity, message: said } });
      return new OwnerMergeRefusal('github_refused', busy
        ? 'GitHub is limiting requests, so it did not merge it. Press Merge again in a few minutes.'
        : `GitHub did not merge it.${quoted} Open the PR to see why.`);
    };
    let answer: GhMergeResult;
    try {
      answer = await host.mergePull({ repo, number: link.number, sha: head });
    } catch (error) {
      const status = ghHttpStatus(error);
      if (ghRateLimited(error)) throw refuse(githubSentence(error), true);
      if (status !== null && status >= 400 && status < 500) throw refuse(githubSentence(error));
      // A timeout or a server error: the merge may have happened. Another
      // press reads the pull request first, so it is never merged twice.
      this.options.log?.('warn', 'owner merge: no clear answer from GitHub', { job: jobId, pr: link.number, error: String(error).slice(0, 300) });
      throw new OwnerMergeFailed('GitHub did not answer clearly, so the PR may or may not be merged. Open the PR to check, or press Merge again.', error);
    }
    if (!answer.merged) throw refuse(answer.message === '' ? null : answer.message.slice(0, 200));
    ledger.appendCustomEvent({ kind: OWNER_MERGE_MERGED_EVENT, jobId, payload: { ...identity, merge_commit_sha: answer.sha } });
    this.options.log?.('info', 'owner merge: merged from the board', { job: jobId, pr: link.number, head });
    return { merged: true, number: link.number, url: prUrl };
  }

  /** The row's own gate, asked now; the ready pull request's link. */
  private requireReady(jobId: string, sha: string): string {
    const { ledger } = this.options;
    const now = (this.options.now ?? Date.now)();
    const job = ledger.getJob(jobId);
    if (job === null) throw new OwnerMergeRefusal('not_found', 'GC does not know this heist.');
    const rounds = ledger.listRounds(jobId).map((round) => ({ id: round.id, status: round.status, verdict: round.verdict, targetRef: round.targetRef }));
    const standing = ownerReadyStanding(ledger, { id: job.id, repo: job.repo, title: job.title, status: job.status, prUrl: job.prUrl, rounds }, now);
    if (standing.row === null) throw new OwnerMergeRefusal('not_ready', `Not merged: ${standing.why}.`);
    if (standing.row.sha.toLowerCase() !== sha.toLowerCase()) {
      throw new OwnerMergeRefusal('not_ready', 'Not merged: the pull request has a newer commit than the one shown.');
    }
    if (autoMergeHasHead(ledger, jobId, sha, now)) throw new OwnerMergeRefusal('in_progress', 'This pull request is already merged, or GC is merging it now.');
    return standing.row.prUrl;
  }

  /** What GitHub shows now, where it differs from what the row rests on. */
  private requireMergeable(jobId: string, pull: GhPull, sha: string): void {
    if (pull.merged) throw new OwnerMergeRefusal('already_merged', 'It is already merged on GitHub; the board catches up shortly.');
    if (pull.state !== 'open') throw new OwnerMergeRefusal('not_ready', 'Not merged: the pull request is closed.');
    if (pull.headSha?.toLowerCase() !== sha.toLowerCase()) {
      throw new OwnerMergeRefusal('not_ready', 'Not merged: a newer commit was pushed, and it has not been reviewed yet.');
    }
    if (pull.draft === true) throw new OwnerMergeRefusal('not_ready', 'Not merged: the pull request is a draft.');
    const base = pull.baseRef ?? null;
    const given = this.givenBases(jobId);
    const expected = given.length > 0 ? given : typeof pull.defaultBranch === 'string' ? [pull.defaultBranch] : [];
    if (base === null || expected.length === 0) {
      throw new OwnerMergeRefusal('not_ready', 'Not merged: GC cannot tell which branch it should go into. Open the PR to merge it.');
    }
    const other = expected.find((branch) => branch !== base);
    if (other !== undefined) {
      throw new OwnerMergeRefusal('not_ready', `Not merged: the pull request now targets "${base}", not "${other}".`);
    }
    // The row rests on the poll's last read; a check may have failed since.
    if (pull.mergeableState === null || pull.mergeableState === 'unknown') {
      throw new OwnerMergeRefusal('not_ready', 'Not merged: GitHub is still working out whether it can merge. Press Merge again in a moment.');
    }
    if (pull.mergeableState !== 'clean') {
      throw new OwnerMergeRefusal('not_ready', 'Not merged: GitHub no longer shows it as ready to merge. Open the PR to see why.');
    }
  }

  /** The branches the work was given to go into: the job's own, and the one
   * its checkout was made from (a dispatched job records only that). */
  private givenBases(jobId: string): readonly string[] {
    const { ledger } = this.options;
    const lane = ledger.listWorktrees({ jobId }).find((record) => record.kind === 'job' && record.status !== 'swept');
    const payload = lane === undefined ? null : ledger.latestJobEventByPayloadField(jobId, LANE_BASE_BRANCH_EVENT, 'id', lane.id)?.payload;
    const recorded = typeof payload === 'object' && payload !== null ? (payload as { readonly base_branch?: unknown }).base_branch : null;
    return [ledger.getJob(jobId)?.baseBranch, recorded].filter((branch): branch is string => typeof branch === 'string' && branch !== '');
  }
}
