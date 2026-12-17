import { join } from 'node:path';

/**
 * The bootstrap manifest's repo-relative name and path, alone here so code
 * that only needs the name (plan set-up briefings, onboarding briefings)
 * does not import the parser, its TOML dependency or Perkins's artifacts.
 */
export const MANIFEST_DIR = '.gru-command';
export const MANIFEST_FILE = 'worktree.toml';
export const MANIFEST_PATH = join(MANIFEST_DIR, MANIFEST_FILE);
