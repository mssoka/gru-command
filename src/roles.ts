import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Role } from './config.js';

/**
 * Product-native role definitions (SPEC ruling 15): roles are prompt +
 * tool set + skills + cwd policy, runtime-agnostic. Every persona lives
 * in `roles/<role>.md` — the file is the source of truth, loaded here at
 * module load (fail-loud when missing or empty: the product ships every
 * one, and a session without its persona is a session we refuse to
 * host).
 */

export interface RoleDefinition {
  readonly role: Role;
  /** System prompt for sessions hosted under this role. */
  readonly systemPrompt: string;
  /** Built-in tool names enabled for this role (pi tool ids; adapters map). */
  readonly tools: readonly string[];
  /**
   * Skill names the role is trained on (runtime-agnostic ids). They are
   * NOT injected by this service — skills resolve from the PROJECT's own
   * skills folders at spawn (SPEC ruling 17: project knowledge travels
   * with the project, discovered from the session cwd).
   */
  readonly skills: readonly string[];
  /**
   * Stable internal flag for build-workflow roles: new implementation jobs
   * receive GC-owned resources and explicit context; historical lanes retain
   * their original BMAD workflow. Project conventions remain relevant.
   */
  readonly managedBmadRuntime: boolean;
  /**
   * Working-directory policy (SPEC ruling 17): 'workspace_root' hosts at
   * the workspace root (the chat Gru, ops, memory); 'spawn_provided'
   * REQUIRES an explicit cwd per spawn — the dispatch flow roots the
   * role in the project worktree it serves.
   */
  readonly cwd: 'workspace_root' | 'spawn_provided';
}

/** `<package>/roles/` — src/ and dist/ both sit one level below the
 * package root, so one relative path serves dev and built layouts. */
const ROLES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'roles');

const ROLE_PROMPT_FILES: Readonly<Record<Role, string>> = {
  gru: 'gru.md',
  silas: 'silas.md',
  minion: 'minion.md',
  perkins: 'perkins.md',
  bob: 'bob.md',
  margo: 'margo.md',
};

function loadRoleSystemPrompt(role: Role): string {
  const file = join(ROLES_DIR, ROLE_PROMPT_FILES[role]);
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch (error) {
    throw new Error(
      `${role} role prompt ${file} is unreadable (${String(error)}); ` +
        'the product ships one prompt file per role — restore it before hosting sessions',
    );
  }
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new Error(`${role} role prompt ${file} is empty — the role needs its persona`);
  }
  return trimmed;
}

export const ROLE_DEFINITIONS: Readonly<Record<Role, RoleDefinition>> = {
  gru: {
    role: 'gru',
    systemPrompt: loadRoleSystemPrompt('gru'),
    tools: ['read', 'bash', 'grep', 'find', 'ls'],
    skills: [],
    managedBmadRuntime: false,
    cwd: 'workspace_root',
  },
  silas: {
    role: 'silas',
    systemPrompt: loadRoleSystemPrompt('silas'),
    tools: ['read', 'bash', 'grep', 'find', 'ls'],
    skills: ['ops-dispatch', 'ledger-closeout'],
    managedBmadRuntime: false,
    cwd: 'workspace_root',
  },
  minion: {
    role: 'minion',
    systemPrompt: loadRoleSystemPrompt('minion'),
    tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
    skills: ['build-verify', 'worktree-hygiene'],
    managedBmadRuntime: true,
    cwd: 'spawn_provided',
  },
  perkins: {
    role: 'perkins',
    systemPrompt: loadRoleSystemPrompt('perkins'),
    tools: ['read', 'grep', 'find', 'ls'],
    // Hybrid review sessions never load role skills: the pinned policy is
    // their only prompt authority (lens-* fleet declarations are retired).
    skills: [],
    managedBmadRuntime: false,
    cwd: 'spawn_provided',
  },
  bob: {
    role: 'bob',
    systemPrompt: loadRoleSystemPrompt('bob'),
    tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
    skills: ['memory-consolidation'],
    managedBmadRuntime: false,
    cwd: 'workspace_root',
  },
  // The planner (#693, docs/PLAN-ROOM.md): she reads the workspace and
  // writes only through the plan routes, so she has no edit or write tool.
  margo: {
    role: 'margo',
    systemPrompt: loadRoleSystemPrompt('margo'),
    tools: ['read', 'bash', 'grep', 'find', 'ls'],
    skills: [],
    managedBmadRuntime: false,
    cwd: 'workspace_root',
  },
};

/**
 * SPEC ruling 17 guard: a 'spawn_provided' role without an explicit cwd
 * is a dispatch bug (the agent would silently land at the workspace root
 * and lose the project's conventions and its lane-bound workflow). Fail
 * loud at the call site instead. Returns the cwd for chaining.
 */
export function requireSpawnCwd(role: Role, cwd: string | undefined): string {
  if (ROLE_DEFINITIONS[role].cwd !== 'spawn_provided') return cwd ?? '';
  if (cwd === undefined || cwd === '') {
    throw new Error(
      `role "${role}" requires an explicit spawn cwd (the project worktree it serves) — ` +
        'refusing to host it at the workspace root (SPEC ruling 17)',
    );
  }
  return cwd;
}
