import { afterEach, describe, expect, it } from 'vitest';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configPathFor, loadConfig, type Role, type RuntimeId } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { ChildWorkerService } from '../src/dispatch/child-workers.js';
import { CLAUDE_CODE_CAPABILITIES, PI_CAPABILITIES } from '../src/runtime/capabilities.js';
import { RuntimeRegistry, serviceRegistryOptions } from '../src/runtime/registry.js';
import { CHILD_WORKER_TOOL_NAMES, type AgentHandle, type AgentRuntime, type RuntimeEvent, type RuntimeEventListener, type SpawnOptions } from '../src/runtime/types.js';
import type { SessionStore } from '../src/sessions/store.js';
import { Supervisor, type SupervisorRestartPolicy } from '../src/supervision/supervisor.js';
import { serviceWorkflowAuthority } from '../src/workflows/session.js';
import { UnavailableWorktreePort } from '../src/dispatch/worktree-port.js';
import { makeWorkflowLane } from './helpers/workflow-lane.js';
import { NO_REVIEW_OWNER_LEDGER } from './helpers/no-review-owner-ledger.js';

/**
 * Issue #161, lead review item 1: a supervision restart of a parent minion,
 * through the REAL Supervisor and the REAL registry with the service's own
 * workflow identity lookup. The child-worker restart policy must not change
 * what a claude-code minion's restart hands its adapter (origin/main's
 * policy returned nothing for a parent), and on pi the tools are wired only
 * into a session that holds the id they are bound to.
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

/** What an adapter was handed, comparable across two runs: the fixture's
 * own temp root is masked, and the managed-skill binding (a pure function of
 * the lane, hashed over its path) is left out. */
function comparable(options: SpawnOptions | null, root: string): unknown {
  if (options === null) return null;
  const { managedSkills: _managedSkills, ...rest } = options;
  return JSON.parse(JSON.stringify({ ...rest, nativeTools: options.nativeTools?.map((tool) => tool.name) },
    (_key, value: unknown) => (typeof value === 'function' ? undefined : typeof value === 'string' ? value.split(root).join('<root>') : value)));
}

function boundIds(options: SpawnOptions): readonly string[] {
  return (options.nativeTools ?? []).map((tool) => (JSON.parse(tool.authorityManifest!) as { parentAgentId: string }).parentAgentId);
}

/** One parent minion that dies mid-turn; returns what its restart spawn handed the adapter. */
async function restartOf(input: { readonly runtime: RuntimeId; readonly policy: 'branch' | 'origin-main'; readonly withSessionFile: boolean }) {
  // A real assigned linked job worktree: the service's workflow lookup checks it.
  const f = makeWorkflowLane('job-1');
  const dir = f.dataDir;
  writeFileSync(configPathFor(dir), `[runtimes]\ndefault = "${input.runtime}"\n`, 'utf-8');
  const config = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  const notifications = new NotificationCenter({ ledger, bus });
  ledger.addJob({ id: 'job-1', repo: 'app', title: 'parent job', briefing: 'Build it.' });
  ledger.setJobStatus('job-1', 'working');
  ledger.registerWorktree(f.lane);
  const lane = f.lane;
  class Port extends UnavailableWorktreePort {
    override getWorktree(id: string) { return ledger.getWorktree(id); }
    override listWorktrees() { return ledger.listWorktrees(); }
  }
  const worktrees = new Port();
  const authority = serviceWorkflowAuthority(dir, () => ledger);
  const seen: SpawnOptions[] = [];
  const emitters: ((event: RuntimeEvent) => void)[] = [];
  let count = 0;
  const adapter = (id: RuntimeId): AgentRuntime => ({
    id, capabilities: id === 'pi' ? PI_CAPABILITIES : CLAUDE_CODE_CAPABILITIES,
    health: () => ({ state: 'ok' }), dispose: async () => {},
    spawn: async (role: Role, options: SpawnOptions = {}): Promise<AgentHandle> => {
      seen.push(options);
      // The real claude-code adapter's refusal (src/runtime/claude-adapter.ts).
      if (id === 'claude-code' && (options.nativeTools?.length ?? 0) > 0) throw new Error('claude-code cannot host product-native non-review tools');
      const ordinal = ++count;
      const sessionFile = options.resumeFile ?? (input.withSessionFile ? join(dir, `session-${ordinal}.jsonl`) : null);
      if (sessionFile !== null) writeFileSync(sessionFile, '');
      let state: 'idle' | 'streaming' | 'error' | 'disposed' = 'idle';
      const listeners = new Set<RuntimeEventListener>();
      const emit = (event: RuntimeEvent): void => {
        if (event.type === 'state') state = event.state as typeof state;
        for (const listener of listeners) listener(event);
      };
      emitters.push(emit);
      return {
        id: options.agentId ?? `session-${ordinal}`, role, sessionFile, capabilities: id === 'pi' ? PI_CAPABILITIES : CLAUDE_CODE_CAPABILITIES,
        prompt: async () => {}, steer: async () => {}, followUp: async () => {},
        health: () => ({ state, lastActivity: null, sessionFile }),
        hasLiveProcess: () => state === 'streaming', isCompacting: () => false,
        cessationEvidence: () => (state === 'disposed' ? 'ceased' : 'unknown'),
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        dispose: async () => { emit({ type: 'state', state: 'disposed' }); },
      };
    },
  });
  const adapters = { pi: adapter('pi'), 'claude-code': adapter('claude-code') } as const;
  class Recording extends RuntimeRegistry {
    override runtimeFor(id: RuntimeId): AgentRuntime { return adapters[id]; }
  }
  const registry = new Recording(serviceRegistryOptions({
    config, store: {} as SessionStore, reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER,
    workflowLaneFor: authority.workflowLaneFor, workflowBuildFor: authority.workflowBuildFor,
    workflowAgentFor: authority.workflowAgentFor, workflowJobScopesFor: authority.workflowJobScopesFor,
  }));
  const children = new ChildWorkerService({ ledger, worktrees, spawner: (role, options) => registry.spawn(role, options ?? {}) });
  // origin/main's ChildWorkerService.restartPolicy answered only for tracked children.
  const policy = (agentId: string, role: Role): SupervisorRestartPolicy | undefined =>
    input.policy === 'branch' ? children.restartPolicy(agentId, role) : undefined;
  const failures: string[] = [];
  const supervisor = new Supervisor({ registry, ledger, notifications, config: { ...config.supervision, enabled: true }, restartPolicyFor: policy,
    log: (_level, msg, fields) => { if (msg === 'restart rung failed') failures.push(String((fields as { error?: unknown } | undefined)?.error)); } });
  cleanup.push(() => { db.close(); rmSync(f.root, { recursive: true, force: true }); },
    () => children.dispose(), () => supervisor.dispose());
  // Dispatched as src/dispatch/service.ts does it: a product-owned id, offered the tools.
  const parent = await registry.spawn('minion', { cwd: lane.path, agentId: 'minion_parent', nativeTools: children.parentTools('minion_parent') });
  ledger.registerAgent({ id: parent.id, role: 'minion', jobId: 'job-1', sessionFile: parent.sessionFile, parentage: 'top-level' });
  emitters[0]!({ type: 'state', state: 'streaming' });
  emitters[0]!({ type: 'turn_start' });
  emitters[0]!({ type: 'error', error: 'transport died', fatal: true });
  // The restart either reaches the adapter or its first rung fails by name.
  const deadline = Date.now() + 10_000;
  while (seen.length < 2 && failures.length === 0) {
    if (Date.now() > deadline) throw new Error(`the supervisor never restarted the ${input.runtime} parent`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { first: seen[0]!, restart: seen[1] ?? null, failure: failures[0] ?? null, root: f.root, sessionFile: parent.sessionFile };
}

describe('a parent minion\'s supervision restart (issue #161, lead review item 1)', () => {
  it('a claude-code parent\'s restart does what origin/main did, with and without a resume file', async () => {
    for (const withSessionFile of [true, false]) {
      const label = withSessionFile ? 'resume file' : 'no resume file';
      const branch = await restartOf({ runtime: 'claude-code', policy: 'branch', withSessionFile });
      const main = await restartOf({ runtime: 'claude-code', policy: 'origin-main', withSessionFile });
      expect(comparable(branch.restart, branch.root), label).toEqual(comparable(main.restart, main.root));
      expect(branch.failure, label).toBe(main.failure);
      expect(branch.restart?.nativeTools, label).toBeUndefined();
    }
  });

  it('a pi parent resumed from its file gets the tools bound to the id it holds; with no file it does what origin/main did', async () => {
    const resumed = await restartOf({ runtime: 'pi', policy: 'branch', withSessionFile: true });
    expect(resumed.failure).toBeNull();
    expect(resumed.restart?.resumeFile).toBe(resumed.sessionFile);
    expect(resumed.restart?.agentId).toBe('minion_parent');
    expect(resumed.restart?.nativeTools?.map((tool) => tool.name)).toEqual(CHILD_WORKER_TOOL_NAMES);
    expect(new Set(boundIds(resumed.restart!))).toEqual(new Set(['minion_parent']));
    const main = await restartOf({ runtime: 'pi', policy: 'origin-main', withSessionFile: true });
    const { nativeTools: _tools, ...withoutTools } = resumed.restart!;
    expect(comparable(withoutTools, resumed.root)).toEqual(comparable(main.restart, main.root));
    const fresh = await restartOf({ runtime: 'pi', policy: 'branch', withSessionFile: false });
    const freshMain = await restartOf({ runtime: 'pi', policy: 'origin-main', withSessionFile: false });
    expect(comparable(fresh.restart, fresh.root)).toEqual(comparable(freshMain.restart, freshMain.root));
    expect(fresh.failure).toBe(freshMain.failure);
    expect(fresh.restart?.nativeTools).toBeUndefined();
  });
});
