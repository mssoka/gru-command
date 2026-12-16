import { compileCaptureGlob, type CaptureGlob } from '../media/capture-paths.js';
import {
  CODE_EXTENSIONS,
  isAgentInstructionFile,
  isBuildOrConfigName,
  LOW_RISK_REFUSAL_TEXT,
  testStanding,
} from './low-risk.js';
import {
  carryAncestor,
  carryCommit,
  carryDeadline,
  carryDiff,
  carryStore,
  CoverageDeadlineError,
  COVERAGE_CARRY_DEADLINE_MS,
  COVERAGE_PATH_MAX_BYTES,
  isDocumentation,
  isGruCommandPath,
  REVIEW_DELTA_MAX_PATHS,
  soleMergeBase,
  type CarryDeadline,
  type CarryRead,
  type CoverageDiffRecord,
} from './review-source.js';

/**
 * Issue #712: in a repository the owner set to `"reviewed"`, GC merges any
 * pull request Perkins passed and CI found green, code included. This
 * module decides, in code, from the exact commits, which changes still wait
 * for the owner whatever the setting: a change that can alter how it is
 * judged (CI, build and test configuration, GC's own rules), who it
 * instructs (agent instructions), who must approve it, code Perkins does not
 * see (dependencies, submodules, binaries), or what a revert cannot undo
 * (deploys, database migrations). The owner can add paths of their own in
 * GC's config (`[merge.wait]`), never in the repository.
 *
 * Every rule is a fixed list across languages, matched on case-folded names.
 * Where a name could be one of these files or an ordinary one, it waits: a
 * wrong automatic merge is far worse than a missed one. Code and deleted
 * files merge: Perkins read them.
 */

/** Why a change waits for the owner in a `"reviewed"` repository. */
export type ReviewedRefusal =
  | 'repository_unavailable'
  | 'shallow_repository'
  | 'deadline_exceeded'
  | 'base_unknown'
  | 'head_unknown'
  | 'not_ancestor'
  | 'target_unknown'
  | 'several_merge_bases'
  | 'no_change'
  | 'delta_unreadable'
  | 'delta_record_unreadable'
  | 'delta_too_large'
  | 'path_too_long'
  | 'gru_command_changed'
  | 'owner_wait_path'
  | 'ci_configuration'
  | 'agent_instructions'
  | 'instructions_unreadable'
  | 'hidden_path'
  | 'not_a_plain_file'
  | 'code_owners_or_hooks'
  | 'dependencies'
  | 'deploy_or_infrastructure'
  | 'migration'
  | 'build_or_config_file'
  | 'test_setup_file'
  | 'binary_file'
  | 'binary_unreadable';

/** Each reason in the words the owner and Gru read. */
export const REVIEWED_REFUSAL_TEXT: Readonly<Record<ReviewedRefusal, string>> = {
  repository_unavailable: LOW_RISK_REFUSAL_TEXT.repository_unavailable,
  shallow_repository: LOW_RISK_REFUSAL_TEXT.shallow_repository,
  deadline_exceeded: LOW_RISK_REFUSAL_TEXT.deadline_exceeded,
  base_unknown: LOW_RISK_REFUSAL_TEXT.base_unknown,
  head_unknown: LOW_RISK_REFUSAL_TEXT.head_unknown,
  not_ancestor: LOW_RISK_REFUSAL_TEXT.not_ancestor,
  target_unknown: LOW_RISK_REFUSAL_TEXT.target_unknown,
  several_merge_bases: LOW_RISK_REFUSAL_TEXT.several_merge_bases,
  no_change: LOW_RISK_REFUSAL_TEXT.no_change,
  delta_unreadable: LOW_RISK_REFUSAL_TEXT.delta_unreadable,
  delta_record_unreadable: LOW_RISK_REFUSAL_TEXT.delta_record_unreadable,
  delta_too_large: LOW_RISK_REFUSAL_TEXT.delta_too_large,
  path_too_long: LOW_RISK_REFUSAL_TEXT.path_too_long,
  gru_command_changed: LOW_RISK_REFUSAL_TEXT.gru_command_changed,
  owner_wait_path: 'it changes a path you asked GC to always leave to you',
  ci_configuration: 'it changes how CI runs, and CI decides what counts as green',
  agent_instructions: 'it changes instructions that agents read',
  instructions_unreadable: 'GC could not read the agent instructions to see which files they include',
  hidden_path: LOW_RISK_REFUSAL_TEXT.hidden_path,
  not_a_plain_file: 'it changes a symlink or a submodule, so Perkins saw a pointer and not the code',
  code_owners_or_hooks: 'it changes who must approve changes, or the hooks git runs',
  dependencies: 'it changes the project\'s dependencies, which bring in code Perkins does not see',
  deploy_or_infrastructure: 'it changes how the project is deployed or run elsewhere, and a revert does not undo a deploy',
  migration: 'it changes a database migration, and a revert does not undo a migration that ran',
  build_or_config_file: LOW_RISK_REFUSAL_TEXT.build_or_config_file,
  test_setup_file: LOW_RISK_REFUSAL_TEXT.test_setup_file,
  binary_file: 'it changes a file Perkins cannot read (a binary that is not a picture)',
  binary_unreadable: 'GC could not tell which changed files are binary',
};

export interface ReviewedFile {
  readonly path: string;
  /** `A` added, `M` modified, `D` deleted, `T` type changed. */
  readonly status: CoverageDiffRecord['status'];
}

export type ReviewedJudgement =
  | { readonly mergeable: true; readonly base: string; readonly head: string; readonly files: readonly ReviewedFile[] }
  | { readonly mergeable: false; readonly reason: ReviewedRefusal; readonly path: string | null };

export interface ReviewedInput {
  /** A repository holding both commits (the lane's repository). */
  readonly repoPath: string;
  /** The merge base of the head with the pull request's target branch. */
  readonly base: string;
  readonly head: string;
  /** The target branch's newest commit, as GitHub reported it with the merge
   * base; null when unknown (needed only when the change holds a merge). */
  readonly target: string | null;
  /** The commit whose agent instructions are read for their imports: the
   * base the lane was cut from, never the change itself. */
  readonly rulesAt: string;
  /** The owner's own paths that always wait (`[merge.wait]`), as globs. */
  readonly ownerWait: readonly string[];
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

// ------------------------------------------------------------------
// Names, across languages
// ------------------------------------------------------------------

/** A file name as a case-folding filesystem may match it. */
function folded(name: string): string {
  return name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The extension after the last dot, folded; '' when there is none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : folded(name.slice(dot + 1));
}

/** The part of a file name before its first dot, folded. */
function stemOf(name: string): string {
  const dot = name.indexOf('.', 1);
  return folded(dot < 0 ? name : name.slice(0, dot));
}

/** CI configuration that is not a hidden path (a hidden one waits anyway). */
const CI_NAMES: ReadonlySet<string> = new Set([
  'jenkinsfile', 'azure-pipelines.yml', 'azure-pipelines.yaml', 'bitbucket-pipelines.yml', 'appveyor.yml', 'appveyor.yaml',
  'cloudbuild.yaml', 'cloudbuild.yml', 'cloudbuild.json', 'buildspec.yml', 'buildspec.yaml', 'codemagic.yaml', 'bitrise.yml',
  'wercker.yml', 'cirrus.yml', 'semaphore.yml',
]);
/** A top-level folder of CI scripts and settings. */
const CI_FOLDERS: ReadonlySet<string> = new Set(['ci', '.ci']);
/** Hidden folders and files that hold CI settings. */
const CI_HIDDEN: readonly string[] = [
  '.github/workflows/', '.github/actions/', '.gitlab-ci.yml', '.gitlab/', '.circleci/', '.buildkite/', '.travis.yml', '.drone.yml',
  '.woodpecker', '.forgejo/', '.gitea/', '.cirrus.yml', '.semaphore/', '.appveyor.yml', '.azure-pipelines/', '.tekton/',
];
/** Hidden folders and files agents read as instructions or settings. */
const AGENT_HIDDEN_FOLDERS: ReadonlySet<string> = new Set([
  '.claude', '.cursor', '.agents', '.agent', '.windsurf', '.codex', '.pi', '.gemini', '.continue', '.aider', '.roo', '.kiro', '.clinerules',
]);
const AGENT_HIDDEN_FILES: ReadonlySet<string> = new Set([
  '.cursorrules', '.windsurfrules', '.clinerules', '.aider.conf.yml', '.roomodes', 'copilot-instructions.md', '.mcp.json',
]);
/** Who must approve a change, and the hooks git runs. */
const OWNER_AND_HOOK_NAMES: ReadonlySet<string> = new Set(['codeowners', 'lefthook.yml', 'lefthook.yaml', 'lefthook.json', 'lefthook-local.yml']);

/** Dependency manifests and lock files, by exact folded name. */
const DEPENDENCY_NAMES: ReadonlySet<string> = new Set([
  'package.json', 'npm-shrinkwrap.json', 'pnpm-workspace.yaml', 'deno.json', 'deno.jsonc', 'go.mod', 'go.sum', 'go.work', 'go.work.sum',
  'pipfile', 'pyproject.toml', 'setup.cfg', 'environment.yml', 'environment.yaml', 'gemfile', 'gems.rb', 'gems.locked',
  'composer.json', 'mix.exs', 'rebar.config', 'gleam.toml', 'manifest.toml', 'pubspec.yaml', 'package.swift', 'package.resolved',
  'podfile', 'cartfile', 'cartfile.resolved', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'gradle.properties', 'libs.versions.toml', 'pom.xml', 'build.sbt', 'packages.config', 'directory.packages.props',
  'directory.build.props', 'directory.build.targets', 'global.json', 'nuget.config', 'vcpkg.json', 'conanfile.txt', 'conanfile.py',
  'flake.nix', 'default.nix', 'shell.nix', 'cabal.project', 'stack.yaml', 'package.yaml', 'dune-project', 'project.toml',
  'description', 'elm.json', 'shard.yml', 'build.zig', 'build.zig.zon', 'cmakelists.txt', 'meson.build', 'module.bazel',
  'workspace', 'workspace.bazel', 'build.bazel', 'build',
]);
/** Dependency families by the folded name's start (`Cargo.toml`,
 * `Cargo.lock`, `Gemfile.lock`, `requirements-dev.txt`). */
const DEPENDENCY_PREFIXES: readonly string[] = ['cargo.', 'gemfile', 'requirements', 'constraints', 'pipfile', 'podfile', 'pubspec.', 'shard.'];
/** Dependency families by extension. */
const DEPENDENCY_EXTENSIONS: ReadonlySet<string> = new Set([
  'csproj', 'fsproj', 'vbproj', 'nuspec', 'gemspec', 'cabal', 'opam', 'nimble', 'podspec', 'lock', 'lockb', 'lockfile',
]);
/** Folders that hold other people's code, committed. */
const VENDOR_FOLDERS: ReadonlySet<string> = new Set(['vendor', 'node_modules', 'third_party', 'third-party', 'thirdparty', 'bower_components']);

/** What deploys or runs the project elsewhere, by exact folded name. */
const DEPLOY_NAMES: ReadonlySet<string> = new Set([
  'procfile', 'app.yaml', 'app.yml', 'fly.toml', 'vercel.json', 'netlify.toml', 'render.yaml', 'railway.json', 'railway.toml',
  'serverless.yml', 'serverless.yaml', 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc', 'firebase.json', 'amplify.yml',
  'appspec.yml', 'appspec.yaml', 'skaffold.yaml', 'tiltfile', 'chart.yaml', 'kustomization.yaml', 'kustomization.yml',
  'pulumi.yaml', 'pulumi.yml', 'cdk.json', 'samconfig.toml', 'template.yaml', 'template.yml', 'heroku.yml', 'nixpacks.toml',
  'captain-definition', 'docker-bake.hcl', 'earthfile', 'containerfile', 'dockerfile', 'compose.yml', 'compose.yaml',
]);
/** What deploys, by folded name start (`Dockerfile.prod`,
 * `docker-compose.override.yml`, `Pulumi.dev.yaml`). */
const DEPLOY_PREFIXES: readonly string[] = ['dockerfile', 'containerfile', 'docker-compose', 'compose.', 'pulumi.'];
const DEPLOY_EXTENSIONS: ReadonlySet<string> = new Set(['tf', 'tfvars', 'tfstate', 'hcl', 'dockerfile', 'nomad', 'bicep']);
/** Folders whose files deploy or provision. */
const DEPLOY_FOLDERS: ReadonlySet<string> = new Set([
  'deploy', 'deploys', 'deployment', 'deployments', 'infra', 'infrastructure', 'terraform', 'helm', 'charts', 'k8s', 'kubernetes',
  'kustomize', 'ansible', 'pulumi', 'provisioning', 'ops', 'release', 'releases',
]);
/** Words in a file's name that mark a deploy or release script, as whole
 * words (`deploy.sh`, `do-release.ts`, `publishSite.js`), never inside
 * another word (`publisher.ts`). */
const DEPLOY_WORDS: ReadonlySet<string> = new Set(['deploy', 'deploys', 'release', 'releases', 'publish', 'provision', 'rollout']);

/** A file name's words: split at punctuation and at a lower-to-upper case
 * change, then folded. */
function nameWords(name: string): readonly string[] {
  return name.split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u).filter((word) => word !== '').map(folded);
}

/** Folders that hold database migrations, and schema files. */
const MIGRATION_FOLDERS: ReadonlySet<string> = new Set(['migrations', 'migration', 'migrate', 'alembic', 'flyway', 'liquibase', 'changelogs']);
const SCHEMA_NAMES: ReadonlySet<string> = new Set(['schema.prisma', 'schema.rb', 'structure.sql', 'schema.sql']);

/** Build, test and lint configuration the #702 rules do not name. */
const EXTRA_CONFIG_STEMS: ReadonlySet<string> = new Set([
  'tsconfig', 'jsconfig', 'biome', 'tox', 'pytest', 'mypy', 'ruff', 'phpunit', 'phpstan', 'psalm', 'turbo', 'nx', 'lerna', 'rush',
  'angular', 'taskfile', 'noxfile', 'karma', 'jest', 'vitest', 'playwright', 'cypress', 'babel', 'rollup', 'webpack', 'vite',
  'eslint', 'prettier', 'stylelint', 'commitlint', 'lint-staged', 'renovate', 'dependabot', 'codecov', 'sonar-project',
]);

/** Pictures: binary, and never run. */
const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'avif']);
/** Documents never count as a dependency or deploy file by a word in their
 * name alone (`docs/locking.md`, `docs/release-notes.md`). */
const PROSE_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'rst', 'adoc', ...PICTURE_EXTENSIONS]);

function isCiPath(path: string, segments: readonly string[], name: string): boolean {
  const lower = folded(path);
  if (CI_HIDDEN.some((prefix) => lower.startsWith(prefix))) return true;
  if (segments.length > 1 && CI_FOLDERS.has(folded(segments[0]!))) return true;
  return CI_NAMES.has(name);
}

function isAgentPath(path: string, segments: readonly string[], name: string): boolean {
  if (isAgentInstructionFile(path) || AGENT_HIDDEN_FILES.has(name)) return true;
  return segments.slice(0, -1).some((segment) => AGENT_HIDDEN_FOLDERS.has(folded(segment)));
}

function isDependencyPath(segments: readonly string[], name: string, extension: string): boolean {
  if (segments.slice(0, -1).some((segment) => VENDOR_FOLDERS.has(folded(segment)))) return true;
  if (DEPENDENCY_NAMES.has(name) || DEPENDENCY_EXTENSIONS.has(extension)) return true;
  if (DEPENDENCY_PREFIXES.some((prefix) => name.startsWith(prefix))) return !PROSE_EXTENSIONS.has(extension);
  // A lock file in any language (`package-lock.json`, `yarn.lock`,
  // `pnpm-lock.yaml`, `poetry.lock`, `flake.lock`): any name holding "lock"
  // that is not code or prose. `clock.ts` is code; `locking.md` is prose.
  return name.includes('lock') && !CODE_EXTENSIONS.has(extension) && !PROSE_EXTENSIONS.has(extension);
}

function isDeployPath(segments: readonly string[], name: string, extension: string): boolean {
  if (segments.slice(0, -1).some((segment) => DEPLOY_FOLDERS.has(folded(segment)))) return true;
  if (DEPLOY_NAMES.has(name) || DEPLOY_EXTENSIONS.has(extension)) return true;
  if (DEPLOY_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return !PROSE_EXTENSIONS.has(extension) && nameWords(segments.at(-1)!).some((word) => DEPLOY_WORDS.has(word));
}

function isMigrationPath(segments: readonly string[], name: string): boolean {
  return SCHEMA_NAMES.has(name) || segments.slice(0, -1).some((segment) => MIGRATION_FOLDERS.has(folded(segment)));
}

function isConfigPath(path: string, name: string): boolean {
  return isBuildOrConfigName(path) || EXTRA_CONFIG_STEMS.has(stemOf(name));
}

/**
 * Why one changed path waits for the owner, or null when Perkins's review
 * is enough. The first rule that matches names the reason; `imported` is
 * the set of files the agent instructions include.
 */
export function reviewedPathRefusal(
  record: Pick<CoverageDiffRecord, 'path' | 'oldMode' | 'newMode'>,
  owner: readonly CaptureGlob[],
  imported: ReadonlySet<string>,
  check: () => void = () => {},
): ReviewedRefusal | null {
  const { path } = record;
  const segments = path.split('/');
  const name = folded(baseName(path));
  const extension = extensionOf(name);
  if (isGruCommandPath(path)) return 'gru_command_changed';
  if (owner.length > 0 && isDocumentation(owner, path, check)) return 'owner_wait_path';
  if (isCiPath(path, segments, name)) return 'ci_configuration';
  if (isAgentPath(path, segments, name) || imported.has(path)) return 'agent_instructions';
  if (segments.some((segment) => segment.startsWith('.'))) return 'hidden_path';
  if ([record.oldMode, record.newMode].some((mode) => mode === '120000' || mode === '160000')) return 'not_a_plain_file';
  if (OWNER_AND_HOOK_NAMES.has(name)) return 'code_owners_or_hooks';
  if (isDependencyPath(segments, name, extension)) return 'dependencies';
  if (isDeployPath(segments, name, extension)) return 'deploy_or_infrastructure';
  if (isMigrationPath(segments, name)) return 'migration';
  if (isConfigPath(path, name)) return 'build_or_config_file';
  if (testStanding(path) === 'test_setup_file') return 'test_setup_file';
  return null;
}

// ------------------------------------------------------------------
// Files the agent instructions include (`@path`)
// ------------------------------------------------------------------

/** How deep includes are followed, and how many files are read. */
const IMPORT_DEPTH = 5;
const IMPORT_FILES_MAX = 50;
const INSTRUCTION_READ_MAX_BYTES = 256 * 1024;
const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
/** `@path` at a word start: Claude Code's include syntax in instruction
 * files. `@~/` (the home folder) is outside the repository. */
const IMPORT_TOKEN = /(?:^|[\s(])@((?:\.{1,2}\/|[\p{L}\p{N}_-])[^\s`'"()<>[\]]*)/gu;

/** The repository path `ref` names from the folder `from`, or null when it
 * leaves the repository. */
function resolveRelative(from: string, ref: string): string | null {
  const parts = from === '' ? [] : from.split('/');
  for (const segment of ref.replace(/[.,;:!?]+$/u, '').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length === 0 ? null : parts.join('/');
}

/** The `@path` includes of one instruction file's text, outside code. */
export function instructionImports(text: string, folder: string): readonly string[] {
  const found: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const marker = FENCE.exec(line)?.[1] ?? null;
    if (fence !== null) {
      if (marker !== null && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker !== null) {
      fence = marker;
      continue;
    }
    const outsideCode = line.replace(/`[^`]*`/gu, ' ');
    for (const match of outsideCode.matchAll(IMPORT_TOKEN)) {
      const resolved = resolveRelative(folder, match[1]!);
      if (resolved !== null) found.push(resolved);
    }
  }
  return found;
}

function readText(read: CarryRead, commit: string, path: string): string | null {
  const size = read(['cat-file', '-s', `${commit}:${path}`]);
  if (size.status !== 0 || !(Number(size.stdout.toString('utf-8')) <= INSTRUCTION_READ_MAX_BYTES)) return null;
  const blob = read(['cat-file', 'blob', `${commit}:${path}`]);
  if (blob.status !== 0 || blob.overflow || blob.stdout.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(blob.stdout);
  } catch {
    return null;
  }
}

/** The instruction files in one folder at `commit` (not recursive); null
 * when git cannot list it. */
function instructionFilesIn(read: CarryRead, commit: string, folder: string): readonly string[] | null {
  const result = read(['ls-tree', '-z', '--full-name', commit, folder === '' ? '.' : `${folder}/`]);
  if (result.status !== 0 || result.overflow) return null;
  const files: string[] = [];
  for (const entry of result.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const parsed = /^([0-7]{6}) (\w+) [0-9a-f]+\t([\s\S]+)$/u.exec(entry);
    if (parsed === null) return null;
    if (parsed[2] === 'blob' && isAgentInstructionFile(parsed[3]!)) files.push(parsed[3]!);
  }
  return files;
}

/**
 * The files the agent instructions include by `@path`, read at `commit`:
 * the instruction files in the repository's top folder and in every folder
 * above a changed path (where an agent working on that path loads them),
 * then what those include, up to five levels and fifty files. Null when an
 * instruction file cannot be read: the change then waits.
 */
export function importedByInstructions(read: CarryRead, commit: string, changed: readonly string[], check: () => void): ReadonlySet<string> | null {
  const folders = new Set<string>(['']);
  for (const path of changed) {
    const segments = path.split('/').slice(0, -1);
    for (let depth = 1; depth <= segments.length; depth += 1) folders.add(segments.slice(0, depth).join('/'));
  }
  let frontier: string[] = [];
  for (const folder of folders) {
    check();
    const files = instructionFilesIn(read, commit, folder);
    if (files === null) return null;
    frontier.push(...files);
  }
  const seen = new Set<string>(frontier);
  const imported = new Set<string>();
  for (let level = 0; level < IMPORT_DEPTH && frontier.length > 0; level += 1) {
    const next: string[] = [];
    for (const file of frontier) {
      check();
      if (seen.size > IMPORT_FILES_MAX) return null;
      const text = readText(read, commit, file);
      if (text === null) {
        // An include that names no file at this commit includes nothing.
        if (imported.has(file)) continue;
        return null;
      }
      for (const target of instructionImports(text, file.split('/').slice(0, -1).join('/'))) {
        imported.add(target);
        if (!seen.has(target)) {
          seen.add(target);
          next.push(target);
        }
      }
    }
    frontier = next;
  }
  return imported;
}

// ------------------------------------------------------------------
// Binary files
// ------------------------------------------------------------------

/** The changed paths git reads as binary, or null when it cannot say. */
function binaryPaths(read: CarryRead, base: string, head: string): ReadonlySet<string> | null {
  const result = read(['diff-tree', '-r', '-z', '--numstat', '--no-renames', '--no-commit-id', '--ignore-submodules=none', base, head, '--']);
  if (result.status !== 0 || result.overflow) return null;
  const binary = new Set<string>();
  for (const entry of result.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const parsed = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/u.exec(entry);
    if (parsed === null) return null;
    if (parsed[1] === '-' && parsed[2] === '-') binary.add(parsed[3]!);
  }
  return binary;
}

// ------------------------------------------------------------------
// The judgement
// ------------------------------------------------------------------

/** Whether `base` is the only merge base of the change (the #702 rule: a
 * criss-cross history can hide a change behind a merge base). */
function oneMergeBase(read: CarryRead, base: string, head: string, target: string | null): true | ReviewedRefusal {
  const merges = read(['rev-list', '--count', '--min-parents=2', `${base}..${head}`, '--']);
  const count = merges.status === 0 && !merges.overflow ? Number(merges.stdout.toString('utf-8').trim()) : Number.NaN;
  if (!Number.isInteger(count) || count < 0) return 'delta_unreadable';
  if (count === 0) return true;
  const tip = target === null ? null : carryCommit(read, target.trim().toLowerCase());
  if (tip === null) return 'target_unknown';
  return soleMergeBase(read, tip, head) === base ? true : 'several_merge_bases';
}

function judge(read: CarryRead, input: ReviewedInput, owner: readonly CaptureGlob[], deadline: CarryDeadline): ReviewedJudgement {
  const refuse = (reason: ReviewedRefusal, path: string | null = null): ReviewedJudgement => ({ mergeable: false, reason, path });
  const base = carryCommit(read, input.base.trim().toLowerCase());
  if (base === null) return refuse('base_unknown');
  const head = carryCommit(read, input.head.trim().toLowerCase());
  if (head === null) return refuse('head_unknown');
  const descends = carryAncestor(read, base, head);
  if (descends !== true) return refuse(descends === false ? 'not_ancestor' : 'delta_unreadable');
  const single = oneMergeBase(read, base, head, input.target);
  if (single !== true) return refuse(single);
  const delta = carryDiff(read, base, head, deadline.check);
  if (typeof delta === 'string') return refuse(delta);
  if (delta.length === 0) return refuse('no_change');
  if (delta.length > REVIEW_DELTA_MAX_PATHS) return refuse('delta_too_large');
  const long = delta.find((record) => Buffer.byteLength(record.path, 'utf-8') > COVERAGE_PATH_MAX_BYTES);
  if (long !== undefined) return refuse('path_too_long', long.path);
  const rulesAt = carryCommit(read, input.rulesAt.trim().toLowerCase());
  if (rulesAt === null) return refuse('instructions_unreadable');
  const imported = importedByInstructions(read, rulesAt, delta.map((record) => record.path), deadline.check);
  if (imported === null) return refuse('instructions_unreadable');
  for (const record of delta) {
    deadline.check();
    const reason = reviewedPathRefusal(record, owner, imported, deadline.check);
    if (reason !== null) return refuse(reason, record.path);
  }
  const binary = binaryPaths(read, base, head);
  if (binary === null) return refuse('binary_unreadable');
  for (const record of delta) {
    if (record.status === 'D' || !binary.has(record.path)) continue;
    if (!PICTURE_EXTENSIONS.has(extensionOf(baseName(record.path)))) return refuse('binary_file', record.path);
  }
  return { mergeable: true, base, head, files: delta.map((record) => ({ path: record.path, status: record.status })) };
}

/**
 * Judge whether Perkins's review is enough for `base..head` in a
 * `"reviewed"` repository: nothing in it is on the list that always waits.
 * One deadline covers every git call; it runs synchronously. The owner's
 * globs must already be valid (the config checks them at load).
 */
export function judgeReviewedChange(input: ReviewedInput): ReviewedJudgement {
  const deadline = carryDeadline(input.deadlineMs ?? COVERAGE_CARRY_DEADLINE_MS, input.now ?? Date.now);
  const owner = input.ownerWait.map(compileCaptureGlob);
  try {
    const store = carryStore(input.repoPath, deadline);
    if (typeof store === 'string') return { mergeable: false, reason: store, path: null };
    return judge(store.read, input, owner, deadline);
  } catch (error) {
    if (error instanceof CoverageDeadlineError) return { mergeable: false, reason: 'deadline_exceeded', path: null };
    throw error;
  }
}
