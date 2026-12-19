import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPathFor, loadConfig, type Role, type RuntimeId } from '../../src/config.js';
import { CLAUDE_CODE_CAPABILITIES, PI_CAPABILITIES } from '../../src/runtime/capabilities.js';
import { RuntimeRegistry } from '../../src/runtime/registry.js';
import type { AgentHandle, AgentRuntime, ManagedWorkflowSession, SpawnOptions } from '../../src/runtime/types.js';
import type { SessionStore } from '../../src/sessions/store.js';

/** One adapter spawn the registry made. */
export interface SessionToolSpawn {
  readonly runtime: RuntimeId;
  readonly role: Role;
  readonly options: SpawnOptions;
}

/** The four ways a minion's runtime is decided (issue #161): the role's own
 * runtime, or a task profile that moves it either way. */
export const RUNTIME_CASES: readonly {
  readonly label: string;
  readonly role: RuntimeId;
  readonly profile: RuntimeId | null;
  readonly resolved: RuntimeId;
}[] = [
  { label: 'role pi', role: 'pi', profile: null, resolved: 'pi' },
  { label: 'role claude-code', role: 'claude-code', profile: null, resolved: 'claude-code' },
  { label: 'role pi, profile claude-code', role: 'pi', profile: 'claude-code', resolved: 'claude-code' },
  { label: 'role claude-code, profile pi', role: 'claude-code', profile: 'pi', resolved: 'pi' },
];

/**
 * The REAL RuntimeRegistry over recording adapters: each adapter records the
 * options it was handed and builds the call site's own handle. The
 * claude-code adapter keeps the real adapter's refusal of non-review native
 * tools (src/runtime/claude-adapter.ts), so a call site that let them through
 * would throw here as it would in production; `registry-session-tools.test.ts`
 * proves the same against the real adapters.
 */
export function sessionToolsRegistry(input: {
  readonly roleRuntime: RuntimeId;
  readonly spawn: (role: Role, options: SpawnOptions, runtime: RuntimeId) => Promise<AgentHandle>;
  /** A game-dev build lane whose job has this profile: the registry's own lookup. */
  readonly gameProfile?: { readonly jobId: string; readonly runtime: RuntimeId };
  /** `[dispatch] child_workers` as src/main.ts hands it to the registry. */
  readonly childWorkers?: boolean;
}): { readonly registry: RuntimeRegistry; readonly seen: SessionToolSpawn[]; readonly cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'gru-session-tools-registry-'));
  writeFileSync(configPathFor(home), `[runtimes]\ndefault = "${input.roleRuntime}"\n`, 'utf-8');
  const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
  const seen: SessionToolSpawn[] = [];
  const adapter = (id: RuntimeId): AgentRuntime => ({
    id,
    capabilities: id === 'pi' ? PI_CAPABILITIES : CLAUDE_CODE_CAPABILITIES,
    health: () => ({ state: 'ok' }),
    dispose: async () => {},
    spawn: async (role: Role, options: SpawnOptions = {}) => {
      seen.push({ runtime: id, role, options });
      if (id === 'claude-code' && options.isolatedReview === undefined && options.reviewLead === undefined && (options.nativeTools?.length ?? 0) > 0) {
        throw new Error('claude-code cannot host product-native non-review tools');
      }
      return input.spawn(role, options, id);
    },
  });
  const adapters = { pi: adapter('pi'), 'claude-code': adapter('claude-code') } as const;
  class Recording extends RuntimeRegistry {
    override runtimeFor(id: RuntimeId): AgentRuntime { return adapters[id]; }
  }
  const game = input.gameProfile;
  const registry = new Recording({
    config, store: {} as SessionStore,
    ...(input.childWorkers === undefined ? {} : { childWorkerTools: input.childWorkers }),
    ...(game === undefined ? {} : {
      workflowRuntime: (options: SpawnOptions): ManagedWorkflowSession => ({ cwd: options.cwd!, gameDev: true, jobId: game.jobId }),
      taskProfileForJob: () => ({ profile: 'builder', runtime: game.runtime, model: 'default', thinkingLevel: 'default' }),
    }),
  });
  return { registry, seen, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
