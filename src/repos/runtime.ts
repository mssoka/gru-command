import type { GruCommandConfig } from '../config.js';
import type { LogLevel } from '../logger.js';
import type { ThreadCapture } from '../supervision/thread-capture.js';
import {
  ManagedRepoOverviewTracker,
  type DefaultBranchRunsObservation,
  type GitLabRepoOverviewApiPort,
  type RemoteResolver,
  type RepoOverviewApiPort,
} from './overview.js';

export interface ManagedRepoOverviewRuntimeOptions {
  /** The managed names now (the running registry); absent, the config's. */
  readonly liveRepos?: () => readonly string[];
  readonly api: RepoOverviewApiPort;
  /** The GitLab (`glab` CLI) port for `gitlab` rows; required, so
   * production can never construct the tracker without it. */
  readonly gitlabApi: GitLabRepoOverviewApiPort;
  readonly log?: (level: LogLevel, message: string, fields?: Record<string, unknown>) => void;
  readonly resolveRemote?: RemoteResolver;
  /** The default-branch CI alert (#446) fed by each committed observation. */
  readonly onDefaultBranchRuns?: (observation: DefaultBranchRunsObservation) => void;
  /** Thread stacks for a health look that got no answer (see the tracker). */
  readonly captureThreads?: () => Promise<ThreadCapture>;
  /** Deterministic tracker seams used by the runtime integration tests. */
  readonly intervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Construct the production overview consumer from the validated config.
 * This is the only startup adapter: no discovery fallback exists here. */
export function createManagedRepoOverviewTracker(
  config: Pick<GruCommandConfig, 'workspaceRoot' | 'managedRepos'>,
  options: ManagedRepoOverviewRuntimeOptions,
): ManagedRepoOverviewTracker {
  return new ManagedRepoOverviewTracker({
    workspaceRoot: config.workspaceRoot,
    managedRepos: config.managedRepos,
    ...(options.liveRepos !== undefined ? { liveRepos: options.liveRepos } : {}),
    api: options.api,
    gitlabApi: options.gitlabApi,
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.resolveRemote !== undefined ? { resolveRemote: options.resolveRemote } : {}),
    ...(options.onDefaultBranchRuns !== undefined ? { onDefaultBranchRuns: options.onDefaultBranchRuns } : {}),
    ...(options.captureThreads !== undefined ? { captureThreads: options.captureThreads } : {}),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
