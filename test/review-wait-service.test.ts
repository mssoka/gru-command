import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { pickFreePort, startRealService } from './helpers/real-service.mjs';

/**
 * #704 through the real composition: the compiled `dist/main.js` hosts the
 * wait on the dispatch server, settles it from the service's own event bus
 * and readbacks, decides CI watching from the Silas switch, and answers every
 * open wait when SIGTERM stops the service. The component tests cannot see
 * main.ts: dropping any of those wires leaves them green and fails this one.
 * The runtime is the offline Claude CLI double; a reviewer holds in its turn
 * until the test writes its release file.
 */

const cleanup: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
  while (repos.length > 0) repos.pop()!.cleanup();
});

const TOKEN = 'review-wait-service-token';
const PR = 'https://git.example.invalid/o/r/pull/704';

interface LogLine {
  readonly msg: string;
  readonly [key: string]: unknown;
}

function serviceLog(home: string): LogLine[] {
  const file = join(home, 'logs', 'service.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as LogLine);
}

describe('compiled service: a lane waits for its reviews through the real assembly (#704)', () => {
  it('the route is hosted, CI watching follows the Silas switch, a delivery wakes the wait through the service bus, and SIGTERM answers an open wait', async () => {
    // Real paths: the service refuses an artifact directory under a symlink
    // (the temporary folder is one on macOS).
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gru-review-wait-service-')));
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gru-review-wait-home-')));
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'gru-review-wait-workspace-')));
    cleanup.push(scratch, home, workspace);
    const repo = makeFixtureRepo('review-wait-service');
    repos.push(repo);
    const repoPath = realpathSync(repo.path);
    const target = repo.head();
    const doubleLog = join(scratch, 'double.jsonl');
    const service = await startRealService({
      port: await pickFreePort(), token: TOKEN, home, workspace, keepHome: true, requireWebDist: false,
      extraEnv: { CLAUDE_DOUBLE_LOG: doubleLog }, extraConfig: ['[silas]', 'enabled = false'],
    });
    let stopped = false;
    try {
      const call = async (bearer: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
        const res = await fetch(`${service.baseUrl}${path}`, {
          method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(90_000),
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };
      const opened = (): number => serviceLog(service.home).filter((line) => line.msg === 'review wait opened' && line['job'] === 'lane-w').length;

      // The lane: its turn ends, and its environment carried its job token.
      const lane = await call(TOKEN, '/api/dispatch', { job_id: 'lane-w', repo_path: repoPath, title: 'feature', briefing: 'Build the feature.' });
      expect(lane.status, JSON.stringify(lane.json)).toBe(202);
      const jobToken = await vi.waitFor(() => {
        const runs = existsSync(doubleLog) ? readFileSync(doubleLog, 'utf-8').split('\n').filter((line) => line !== '') : [];
        const lane = runs.map((line) => JSON.parse(line) as { jobToken: string | null }).find((run) => run.jobToken !== null);
        expect(lane).toBeDefined();
        return lane!.jobToken!;
      }, { timeout: 60_000, interval: 200 });

      // Hosted (not 503), and with Silas off GC watches no CI.
      const ci = await call(jobToken, '/api/dispatch/jobs/lane-w/wait', { ci_sha: target });
      expect(ci).toMatchObject({ status: 409, json: { error: 'ci_not_watched', job_id: 'lane-w' } });
      expect(String(ci.json['detail'])).toContain('Silas is off');

      const commission = async (id: string, release: string): Promise<void> => {
        const accepted = await call(jobToken, '/api/dispatch', {
          job_id: id, repo_path: repoPath, title: 'review (edges)', briefing: `Review the change read-only. held:${release}`,
          deliverable: 'review', review_role: 'claims', target_ref: PR, target_sha: target, parent_job_id: 'lane-w', request_id: `${id}-request`,
        });
        expect(accepted.status, JSON.stringify(accepted.json)).toBe(202);
      };

      // A delivery wakes an open wait through the service's own bus and readback.
      const releaseOne = join(scratch, 'rv-1.release');
      await commission('rv-1', releaseOne);
      const first = call(jobToken, '/api/dispatch/jobs/lane-w/wait', { reviews: ['rv-1'], wait_s: 60 });
      await vi.waitFor(() => expect(opened()).toBe(1), { timeout: 30_000, interval: 100 });
      writeFileSync(releaseOne, 'go');
      const settled = await first;
      expect(settled).toMatchObject({ status: 200, json: { outcome: 'settled', reviews: [{ job_id: 'rv-1', state: 'delivered' }] } });
      expect(Number(settled.json['waited_ms'])).toBeLessThan(55_000);

      // SIGTERM answers a wait that is still open.
      await commission('rv-2', join(scratch, 'rv-2.never'));
      const second = call(jobToken, '/api/dispatch/jobs/lane-w/wait', { reviews: ['rv-2'], wait_s: 60 });
      await vi.waitFor(() => expect(opened()).toBe(2), { timeout: 30_000, interval: 100 });
      const stopping = service.stop();
      stopped = true;
      expect(await second).toMatchObject({ status: 200, json: { outcome: 'service_stopping', reviews: [{ job_id: 'rv-2' }] } });
      await stopping;
    } finally {
      if (!stopped) await service.stop();
    }
  }, 180_000);
});
