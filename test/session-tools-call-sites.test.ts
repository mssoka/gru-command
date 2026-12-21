import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role, RuntimeId } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { ChildWorkerService } from '../src/dispatch/child-workers.js';
import { DispatchService } from '../src/dispatch/service.js';
import { rebriefFreshMinion, routeFixDirectiveToMinion } from '../src/dispatch/fix-directive.js';
import { JOB_TASK_PROFILE_EVENT, taskProfileEventPayload } from '../src/game-dev.js';
import { CHILD_WORKER_TOOL_NAMES, type AgentHandle, type SpawnOptions } from '../src/runtime/types.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo } from './helpers/fixture-repo.js';
import { RUNTIME_CASES, sessionToolsRegistry } from './helpers/session-tools-registry.js';

/**
 * Issue #161: each call site that offers a minion its child-worker tools —
 * dispatch, the fix re-brief (both doors) and directive recovery (in
 * restart-recovery-progress.test.ts, beside its fixture) — reaches the
 * adapter through the REAL registry with the tools wired only on pi, and a
 * claude-code minion spawned without them and without a throw, whichever way
 * a task profile moves it. The offered tools are the real ones
 * (ChildWorkerService.parentTools, as src/main.ts wires them).
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

const profileBriefing = (profile: string): string => JSON.stringify({ heist: { id: 'h1', title: 'build it', profile } });

function scene(roleRuntime: RuntimeId, childWorkers?: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'gru-session-tool-sites-'));
  const repo = makeFixtureRepo('fixture-session-tool-sites');
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  const worktrees = new InMemoryWorktreePort(join(dir, 'lanes'), ledger);
  const prompts: string[] = [];
  let n = 0;
  // The call site's own session: a runtime that wired the tools says so.
  const spawn = async (role: Role, options: SpawnOptions): Promise<AgentHandle> => {
    const id = options.agentId ?? `minion-${++n}`;
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, '');
    const wired = (options.nativeTools ?? []).map((tool) => tool.name);
    return {
      role, id, sessionFile,
      capabilities: { streaming: false, steer: 'queued', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false },
      ...(wired.length > 0 ? { reviewTools: wired } : {}),
      async prompt(text: string) { prompts.push(text); },
      async promptWithVerdict(text: string) { prompts.push(text); return { ok: true, error: null }; },
      async steer() {}, async followUp() {},
      subscribe() { return () => {}; },
      health() { return { state: 'idle' as const, lastActivity: null, sessionFile }; },
      cessationEvidence: () => 'ceased' as const,
      async dispose() {},
    };
  };
  const { registry, seen, cleanup: dropRegistry } = sessionToolsRegistry({ roleRuntime, spawn, ...(childWorkers === undefined ? {} : { childWorkers }) });
  const children = new ChildWorkerService({ ledger, worktrees, spawner: (role, options) => registry.spawn(role, options ?? {}) });
  cleanup.push(() => { dropRegistry(); db.close(); repo.cleanup(); rmSync(dir, { recursive: true, force: true }); }, () => children.dispose());
  return { ledger, worktrees, repo, registry, seen, prompts, parentTools: (agentId: string) => children.parentTools(agentId) };
}

/** A working job with its lane, and (for a profile) its recorded assignment. */
async function job(s: ReturnType<typeof scene>, jobId: string, profile: RuntimeId | null): Promise<string> {
  const briefing = profile === null ? 'Build the feature.' : profileBriefing('builder');
  s.ledger.addJob({ id: jobId, repo: 'fixture-session-tool-sites', title: jobId, briefing });
  s.ledger.setJobStatus(jobId, 'working');
  if (profile !== null) {
    s.ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId,
      payload: taskProfileEventPayload({ profile: 'builder', runtime: profile, model: 'default', thinkingLevel: 'default' }) });
  }
  await s.worktrees.createJobWorktree({ repoPath: s.repo.path, jobId });
  return briefing;
}

function expectDecided(s: ReturnType<typeof scene>, resolved: RuntimeId, label: string): void {
  const minions = s.seen.filter((spawn) => spawn.role === 'minion');
  expect(minions.map((spawn) => spawn.runtime), label).toEqual([resolved]);
  const tools = minions[0]!.options.nativeTools?.map((tool) => tool.name) ?? null;
  expect(tools, label).toEqual(resolved === 'pi' ? CHILD_WORKER_TOOL_NAMES : null);
}

describe('child-worker tools at every call site (issue #161)', () => {
  it('dispatch: a pi minion gets them and is told; a claude-code minion spawns without them and is not told', async () => {
    for (const item of RUNTIME_CASES) {
      const s = scene(item.role);
      const dispatch = new DispatchService({
        ledger: s.ledger, worktrees: s.worktrees,
        spawner: (role, options) => s.registry.spawn(role, options ?? {}),
        parentTools: s.parentTools,
        // #799: a game repository's job always names a profile; the role's own runtime is a software job's.
        isGameRepo: () => item.profile !== null,
        resolveTaskProfile: (profile) => ({ profile, runtime: item.profile!, model: 'default', thinkingLevel: 'default' }),
      });
      await dispatch.dispatch({
        jobId: 'job-d', repoPath: s.repo.path, title: 'feature',
        briefing: item.profile === null ? 'Build the feature.' : profileBriefing('builder'),
      });
      expectDecided(s, item.resolved, item.label);
      expect(s.prompts[0]!.includes('`request_child_worker`'), item.label).toBe(item.resolved === 'pi');
      // A told parent learns what its child sees: its own lane at the
      // parent's last commit, so uncommitted work is invisible to it.
      const told = s.prompts[0]!.replace(/\s+/gu, ' ');
      for (const line of ['a checkout of your last commit', 'commit what the child must see first', 'repository-relative paths', 'never your own lane path', 'if a turn of yours ends while a child you started still works, or before you have read its result, and you have not opened your pull request, GC wakes you with its result', '`list_child_workers` always shows it']) {
        expect(told.includes(line), `${item.label}: ${line}`).toBe(item.resolved === 'pi');
      }
    }
  });

  it('[dispatch] child_workers = false: no session gets them or is told, a pi one included, and main hands the key to the registry', async () => {
    expect(readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf-8')).toContain('childWorkerTools: config.dispatch.childWorkers,');
    const s = scene('pi', false);
    const dispatch = new DispatchService({ ledger: s.ledger, worktrees: s.worktrees,
      spawner: (role, options) => s.registry.spawn(role, options ?? {}), parentTools: s.parentTools });
    await dispatch.dispatch({ jobId: 'job-d', repoPath: s.repo.path, title: 'feature', briefing: 'Build the feature.' });
    const briefing = await job(s, 'job-r', null);
    await rebriefFreshMinion({ registry: s.registry, ledger: s.ledger, worktrees: s.worktrees, parentTools: s.parentTools,
      jobId: 'job-r', note: 'continue', briefing });
    await routeFixDirectiveToMinion({ registry: s.registry, ledger: s.ledger, worktrees: s.worktrees, parentTools: s.parentTools,
      jobId: 'job-r', directive: 'Please re-check finding 2.', contract: briefing, freshSession: true, signal: new AbortController().signal });
    const minions = s.seen.filter((spawn) => spawn.role === 'minion');
    expect(minions.map((spawn) => spawn.runtime)).toEqual(['pi', 'pi', 'pi']);
    expect(minions.map((spawn) => spawn.options.nativeTools ?? null)).toEqual([null, null, null]);
    expect(s.prompts[0]!.includes('`request_child_worker`')).toBe(false);
  });

  it('fix re-brief: both doors offer them, and only a pi session gets them', async () => {
    for (const item of RUNTIME_CASES) {
      const s = scene(item.role);
      const briefing = await job(s, 'job-r', item.profile);
      const rebrief = await rebriefFreshMinion({ registry: s.registry, ledger: s.ledger, worktrees: s.worktrees, parentTools: s.parentTools,
        jobId: 'job-r', note: 'continue', briefing });
      expect(rebrief.outcome, item.label).toBe('completed');
      expectDecided(s, item.resolved, `${item.label} (re-brief)`);
      s.seen.length = 0;
      const routed = await routeFixDirectiveToMinion({ registry: s.registry, ledger: s.ledger, worktrees: s.worktrees, parentTools: s.parentTools,
        jobId: 'job-r', directive: 'Please re-check finding 2.', contract: briefing, freshSession: true, signal: new AbortController().signal });
      expect(routed, item.label).toMatchObject({ delivered: true });
      expectDecided(s, item.resolved, `${item.label} (fix directive)`);
    }
  });
});
