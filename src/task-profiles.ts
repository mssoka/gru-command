/**
 * Pure resolved task-profile shapes shared by the services and the web
 * build. No imports: web typechecks can read these without pulling config,
 * game-dev mode, the ledger or SQLite into the browser program.
 */

/** Runtime ids task profiles may resolve to. */
export type TaskProfileRuntime = 'pi' | 'claude-code';

/** A task profile resolved once for a job: its runtime, model reference and
 * thinking level, with the profile name failures name. */
export interface ResolvedTaskProfile {
  readonly profile: string;
  readonly runtime: TaskProfileRuntime;
  readonly model: string;
  readonly thinkingLevel: string;
}

/** The heist profile choices the Plan page shows for game-dev plans. */
export type TaskProfileChoice = ResolvedTaskProfile;
