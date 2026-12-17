import { basename } from 'node:path';
import { repoModeOf, type RepoMode } from '../game-dev.js';
import type { GameDevConfig } from '../config.js';

/** Cached repository-mode seam (issue #746): the loaded config's explicit
 * `[game_dev] repos` decides the mode; nothing is inferred from files,
 * engines or models, and a hot-path lookup never reads disk. The Slice 1
 * WeakMap in src/game-dev.ts already memoizes the set per config object. */
export interface RepoModeResolver {
  modeOfName(repoName: string | null | undefined): RepoMode;
  modeOfPath(repoPath: string | null | undefined): RepoMode;
  isGameName(repoName: string | null | undefined): boolean;
  isGamePath(repoPath: string | null | undefined): boolean;
}

export function repoModeResolver(config: { readonly gameDev?: GameDevConfig }): RepoModeResolver {
  const modeOfName = (repoName: string | null | undefined): RepoMode => repoModeOf(config, repoName);
  const modeOfPath = (repoPath: string | null | undefined): RepoMode =>
    repoPath === null || repoPath === undefined ? 'software' : modeOfName(basename(repoPath.replace(/[\\/]+$/u, '')));
  return {
    modeOfName,
    modeOfPath,
    isGameName: (repoName) => modeOfName(repoName) === 'game',
    isGamePath: (repoPath) => modeOfPath(repoPath) === 'game',
  };
}
