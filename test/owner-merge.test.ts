import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { autoMergeHasHead, ownerMergeAsked } from '../src/dispatch/auto-merge.js';
import { GhApiError, GhTimeoutError, type GhMergeResult, type GhPull } from '../src/dispatch/github-poll.js';
import { OwnerMergeFailed, OwnerMergeRefusal, OwnerMerger } from '../src/dispatch/owner-merge.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';

const H = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const URL_7 = 'https://github.com/acme/app/pull/7';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function rig(ci: 'green' | 'pending' = 'green', jobBase: string | null = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-owner-merge-'));
  const db = new LedgerDb(dir);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ledger = new LedgerApi(db.handle);
  ledger.addJob({ id: 'job-1', repo: 'app', title: 'Tune', ...(jobBase === null ? {} : { baseBranch: jobBase }) });
  ledger.setJobPr('job-1', URL_7);
  ledger.setJobStatus('job-1', 'working');
  ledger.setJobStatus('job-1', 'in-review');
  const round = ledger.addRound({ jobId: 'job-1', targetRef: H });
  ledger.setRoundStatus(round.id, 'live');
  ledger.setRoundVerdict(round.id, 'approved');
  ledger.appendCustomEvent({
    kind: 'github.branch-state', jobId: 'job-1',
    payload: {
      repo: 'acme/app', branch: 'gru/job-1', sha: H, merged: false, pr_open: true, mergeable_state: 'clean', pr_number: 7,
      pr_url: URL_7, merge_commit_sha: null, ci: { sha: H, status: ci, signature: '', failures: [], checks: ['ci'] },
    },
  });
  const calls: string[] = [];
  const host = {
    pull: {
      number: 7, headRef: 'gru/job-1', headSha: H, state: 'open', merged: false, mergeableState: 'clean',
      mergeCommitSha: null, url: URL_7, draft: false, baseRef: 'main', defaultBranch: 'main',
    } as GhPull | Error,
    answer: { merged: true, sha: 'e'.repeat(40), message: '' } as GhMergeResult | Error,
    duringRead: (): void => {},
    async getPull(): Promise<GhPull> {
      calls.push('read');
      host.duringRead();
      if (host.pull instanceof Error) throw host.pull;
      return host.pull;
    },
    async mergePull(input: { readonly number: number; readonly sha: string }): Promise<GhMergeResult> {
      calls.push(`merge #${input.number}@${input.sha}`);
      // The request is on record before GitHub is asked: it is what keeps GC from asking too.
      expect(ownerMergeAsked(ledger, 'job-1', H)).toBe(true);
      if (host.answer instanceof Error) throw host.answer;
      return host.answer;
    },
  };
  return { ledger, host, calls, merger: new OwnerMerger({ ledger, host }), covered: () => autoMergeHasHead(ledger, 'job-1', H, Date.now()) };
}

const refusal = (error: unknown): string => error instanceof OwnerMergeRefusal ? error.code : `not a refusal: ${String(error)}`;

describe('MERGE on a FOR YOU ready row', () => {
  it('merges exactly the shown head, records it, and the row is offered no more', async () => {
    const r = rig();
    expect(await r.merger.merge('job-1', H)).toEqual({ merged: true, number: 7, url: URL_7 });
    expect(r.calls).toEqual(['read', `merge #7@${H}`]);
    expect(r.ledger.latestJobEvent('job-1', 'merge.owner-merged')?.payload).toMatchObject({ head: H, pr: 7, merge_commit_sha: 'e'.repeat(40) });
    expect(r.covered()).toBe(true);
    // The job itself turns `merged` through the poll, as for any merge.
    expect(r.ledger.getJob('job-1')?.status).toBe('in-review');
    expect(await r.merger.merge('job-1', H).catch(refusal)).toBe('in_progress');
    expect(r.calls).toHaveLength(2);
  });

  it('asks GitHub nothing when the row would not show: unknown job, checks not green, another head', async () => {
    const pending = rig('pending');
    expect(await pending.merger.merge('job-1', H).catch(refusal)).toBe('not_ready');
    const r = rig();
    expect(await r.merger.merge('nope', H).catch(refusal)).toBe('not_found');
    expect(await r.merger.merge('job-1', H2).catch(refusal)).toBe('not_ready');
    expect([...pending.calls, ...r.calls]).toEqual([]);
  });

  it('does not merge what GitHub now shows differently', async () => {
    const cases: readonly [Partial<GhPull>, string][] = [
      [{ merged: true, state: 'closed' }, 'already_merged'], [{ state: 'closed' }, 'not_ready'], [{ headSha: H2 }, 'not_ready'],
      [{ draft: true }, 'not_ready'], [{ baseRef: 'release' }, 'not_ready'], [{ baseRef: null }, 'not_ready'],
      // A check that failed, or a rule that blocks it, since the poll's last read.
      [{ mergeableState: 'unstable' }, 'not_ready'], [{ mergeableState: 'blocked' }, 'not_ready'], [{ mergeableState: null }, 'not_ready'],
    ];
    for (const [change, code] of cases) {
      const r = rig();
      r.host.pull = { ...(r.host.pull as GhPull), ...change };
      expect(await r.merger.merge('job-1', H).catch(refusal)).toBe(code);
      expect(r.calls).toEqual(['read']);
      expect(r.ledger.latestJobEvent('job-1', 'merge.owner-requested')).toBeNull();
    }
  });

  it('a hold that lands while GitHub answers the read stops the merge', async () => {
    const r = rig();
    r.host.duringRead = () => { r.ledger.setJobStatus('job-1', 'blocked'); };
    expect(await r.merger.merge('job-1', H).catch(refusal)).toBe('not_ready');
    expect(r.calls).toEqual(['read']);
  });

  it('a second press while the first is asking is refused', async () => {
    const r = rig();
    const first = r.merger.merge('job-1', H);
    expect(await r.merger.merge('job-1', H).catch(refusal)).toBe('in_progress');
    await first;
    expect(r.calls.filter((call) => call.startsWith('merge'))).toHaveLength(1);
  });

  it('GitHub refusing is recorded and leaves the row to the owner', async () => {
    const r = rig();
    r.host.answer = { merged: false, sha: null, message: 'Merge commits are not allowed on this repository.' };
    const error = await r.merger.merge('job-1', H).catch((caught: unknown) => caught);
    expect(refusal(error)).toBe('github_refused');
    expect((error as Error).message).toContain('Merge commits are not allowed');
    expect(r.ledger.latestJobEvent('job-1', 'merge.owner-refused')).not.toBeNull();
    expect(r.covered()).toBe(false);
  });

  it('no clear answer is never reported as merged or refused; the next press reads GitHub first', async () => {
    const r = rig();
    r.host.answer = new GhTimeoutError('merge: timed out');
    const error = await r.merger.merge('job-1', H).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OwnerMergeFailed);
    expect((error as Error).message).toContain('may or may not be merged');
    expect(r.ledger.latestJobEvent('job-1', 'merge.owner-merged')).toBeNull();
    expect(r.ledger.latestJobEvent('job-1', 'merge.owner-refused')).toBeNull();
    r.host.pull = { ...(r.host.pull as GhPull), merged: true, state: 'closed' };
    expect(await r.merger.merge('job-1', H).catch(refusal)).toBe('already_merged');
    expect(r.calls.filter((call) => call.startsWith('merge'))).toHaveLength(1);
  });

  it('a dispatched job records no base of its own: its checkout\'s branch, or else the default branch, decides', async () => {
    const lane = (r: ReturnType<typeof rig>): void => {
      r.ledger.registerWorktree({ id: 'lane-1', kind: 'job', repoPath: '/repos/app', repoName: 'app', path: '/lanes/1', branch: 'gru/job-1', sha: H, jobId: 'job-1' });
      r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: 'job-1', payload: { id: 'lane-1', base_branch: 'develop', base_sha: H } });
    };
    const attempt = async (withLane: boolean, change: Partial<GhPull>): Promise<string> => {
      const r = rig('green', null);
      if (withLane) lane(r);
      r.host.pull = { ...(r.host.pull as GhPull), ...change };
      return r.merger.merge('job-1', H).then(() => 'merged', refusal);
    };
    expect(await attempt(true, { baseRef: 'develop' })).toBe('merged');
    expect(await attempt(true, { baseRef: 'main' })).toBe('not_ready');
    expect(await attempt(false, { baseRef: 'main' })).toBe('merged');
    expect(await attempt(false, { baseRef: 'release' })).toBe('not_ready');
    expect(await attempt(false, { defaultBranch: null })).toBe('not_ready');
  });

  it('reads gh\'s own failures: a 405 is a refusal in GitHub\'s words, a throttle says when to press again, a 502 is unknown', async () => {
    const attempt = async (cause: string) => {
      const r = rig();
      r.host.answer = new GhApiError(`merge: gh exited 1: ${cause}`, cause);
      const error = await r.merger.merge('job-1', H).catch((caught: unknown) => caught);
      return { error: error as Error, refused: r.ledger.latestJobEvent('job-1', 'merge.owner-refused') !== null };
    };
    const refused = await attempt('gh: Required status check "ci" is expected. (HTTP 405)');
    expect([refusal(refused.error), refused.refused]).toEqual(['github_refused', true]);
    expect(refused.error.message).toContain('GitHub said: "Required status check "ci" is expected."');
    const throttled = await attempt('gh: You have exceeded a secondary rate limit. (HTTP 403)');
    expect([refusal(throttled.error), throttled.refused]).toEqual(['github_refused', true]);
    expect(throttled.error.message).toContain('in a few minutes');
    const unknown = await attempt('gh: Bad gateway (HTTP 502)');
    expect(unknown.error).toBeInstanceOf(OwnerMergeFailed);
    expect(unknown.refused).toBe(false);
  });

  it('a refusal after an unanswered press never claims the first one failed', async () => {
    const r = rig();
    r.host.answer = new GhTimeoutError('merge: timed out');
    await r.merger.merge('job-1', H).catch(() => undefined);
    r.host.answer = new GhApiError('merge: gh exited 1: x', 'gh: Merge already in progress (HTTP 405)');
    const error = await r.merger.merge('job-1', H).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OwnerMergeFailed);
    expect((error as Error).message).toContain('an earlier one may have gone through');
    expect(r.ledger.latestJobEvent('job-1', 'merge.owner-refused')).toBeNull();
  });

  it('a pull request GitHub cannot be read for is not asked for', async () => {
    const r = rig();
    r.host.pull = new GhApiError('read: down');
    const error = await r.merger.merge('job-1', H).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OwnerMergeFailed);
    expect((error as Error).message).toContain('did not ask for the merge');
    expect(r.calls).toEqual(['read']);
  });

  it('main wires the board route to the merger', () => {
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toContain('mergeOwnerPr: (jobId, sha) => ownerMerger.merge(jobId, sha),');
  });
});
