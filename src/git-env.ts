/** Environment variables that route git to ANOTHER repository (R8-22):
 * `git rev-parse --local-env-vars` less its config carriers, plus the
 * discovery controls. They are removed for every checkout-scoped git step
 * (Perkins review steps, the project-MCP check), so the repository git
 * touches is exactly the one named by its cwd or -C. Transport and auth
 * settings (GIT_SSH*, GIT_ASKPASS, credential helpers, config parameters)
 * are kept. */
const GIT_ROUTING_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_IMPLICIT_WORK_TREE', 'GIT_PREFIX',
  'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_QUARANTINE_PATH',
] as const;

/** The environment of a checkout-scoped git step: the service's own, minus
 * every repository-routing override; C-locale diagnostics on request. */
export function repositoryGitEnv(cLocale: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of GIT_ROUTING_ENV) delete env[name];
  return cLocale ? { ...env, LC_ALL: 'C' } : env;
}

/** Configuration a reviewer-facing `git diff` reads that can hide or rewrite
 * an entry, pinned to git's own default. A `-c` value outranks every config
 * file (system, global, repository, worktree) and GIT_CONFIG_* parameters:
 * - core.bigFileThreshold: above it git prints "Binary files differ";
 * - core.quotePath, core.abbrev: how header paths and `index` ids are written;
 * - diff.suppressBlankEmpty: whether a blank context line keeps its space. */
const REVIEW_DIFF_CONFIG = [
  '-c', 'core.bigFileThreshold=512m',
  '-c', 'core.quotePath=true',
  '-c', 'core.abbrev=auto',
  '-c', 'diff.suppressBlankEmpty=false',
] as const;

/** `git diff` options that override, with git's default value, a setting from
 * configuration, `.gitattributes` or `.gitmodules`:
 * - --ignore-submodules=none: `diff.ignoreSubmodules`, `submodule.<name>.ignore`
 *   in config or in a tracked `.gitmodules`; either drops a moved pointer;
 * - --submodule=short: `diff.submodule` (a log or inline diff in its place);
 * - --no-ext-diff, --no-textconv: an external diff or a text conversion
 *   (`diff.external`, GIT_EXTERNAL_DIFF, `diff.<driver>.command|textconv`
 *   selected by an attribute) in place of the committed bytes;
 * - -O/dev/null: `diff.orderFile` (git's documented way to cancel it);
 * - -l1000: `diff.renameLimit` (git's current default), which decides which
 *   pairs are reported as renames;
 * - --diff-algorithm=myers, --indent-heuristic, --inter-hunk-context=0:
 *   `diff.algorithm`, `diff.<driver>.algorithm`, `diff.indentHeuristic`,
 *   `diff.interHunkContext`, which move or merge hunks;
 * - --src-prefix=a/ --dst-prefix=b/: `diff.noprefix`, `diff.mnemonicPrefix`,
 *   `diff.srcPrefix`, `diff.dstPrefix`;
 * - --no-color: `color.diff`, `color.ui`. */
const REVIEW_DIFF_OPTIONS = [
  '--ignore-submodules=none',
  '--submodule=short',
  '--no-ext-diff',
  '--no-textconv',
  '-O/dev/null',
  '-l1000',
  '--diff-algorithm=myers',
  '--indent-heuristic',
  '--inter-hunk-context=0',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-color',
] as const;

/** The argv (after `git` and any `-C`) of a `git diff` whose output a reviewer
 * is given: a changed-path list or a patch. Every setting that could hide,
 * drop, reorder or rewrite an entry is pinned to git's default, so the output
 * is what default git prints for the same `options`, on any machine. */
export function reviewDiffArgv(options: readonly string[]): readonly string[] {
  return [...REVIEW_DIFF_CONFIG, 'diff', ...REVIEW_DIFF_OPTIONS, ...options];
}

/** The environment of a reviewer-facing `git diff`: `base` without
 * GIT_DIFF_OPTS, which outranks `--unified` on the command line. */
export function reviewDiffEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { GIT_DIFF_OPTS: _ignored, ...env } = base;
  return env;
}

/** GC's own git identity: the author and committer of every commit GC makes
 * itself (a lane's snapshot, a new repository's README). Never the owner's,
 * never made up per use. */
export const GC_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Gru Command',
  GIT_AUTHOR_EMAIL: 'gru-command@localhost',
  GIT_COMMITTER_NAME: 'Gru Command',
  GIT_COMMITTER_EMAIL: 'gru-command@localhost',
} as const;
