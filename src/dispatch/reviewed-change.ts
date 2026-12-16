import { mergeWaitMatch } from '../config.js';
import {
  CODE_EXTENSIONS,
  foldedPath,
  instructionImportsAt,
  isBuildOrConfigName,
  LOW_RISK_REFUSAL_TEXT,
  startsInstructionImports,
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
 * A file merges only when it is of a kind that can: source code, style
 * sheets and page templates, translations, documents, pictures Perkins can
 * see, and test data. Everything else (settings and data, a file with no
 * extension or one GC does not know) waits: a list of names that wait would
 * always miss one. On top of that, fixed lists across languages, matched on
 * case-folded names, hold files of those kinds by place or name. A deleted
 * file is judged by its path like any other.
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
  | 'hidden_path'
  | 'not_a_plain_file'
  | 'code_owners_or_hooks'
  | 'dependencies'
  | 'deploy_or_infrastructure'
  | 'migration'
  | 'build_or_config_file'
  | 'test_setup_file'
  | 'settings_or_data'
  | 'binary_file'
  | 'binary_unreadable'
  | 'instruction_imports_unreadable'
  | 'sql_file'
  | 'script_file'
  | 'minified_file'
  | 'database_seed'
  | 'project_files_unreadable';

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
  hidden_path: LOW_RISK_REFUSAL_TEXT.hidden_path,
  not_a_plain_file: 'it changes a symlink or a submodule, so Perkins saw a pointer and not the code',
  code_owners_or_hooks: 'it changes who must approve changes, or the hooks git runs',
  dependencies: 'it changes the project\'s dependencies, which bring in code Perkins does not see',
  deploy_or_infrastructure: 'it changes how the project is deployed or run elsewhere, and a revert does not undo a deploy',
  migration: 'it changes a database migration, and a revert does not undo a migration that ran',
  build_or_config_file: LOW_RISK_REFUSAL_TEXT.build_or_config_file,
  test_setup_file: LOW_RISK_REFUSAL_TEXT.test_setup_file,
  settings_or_data: 'it changes a settings or data file',
  binary_file: 'it changes a file Perkins cannot read (a binary that is not a picture, or a file Git LFS keeps elsewhere)',
  binary_unreadable: 'GC could not tell which changed files are binary',
  instruction_imports_unreadable: LOW_RISK_REFUSAL_TEXT.instruction_imports_unreadable,
  sql_file: 'it changes an SQL file, and SQL can change a database in ways a revert does not undo',
  script_file: 'it changes a shell, PowerShell or batch script, and such scripts drive builds, CI and releases',
  minified_file: 'it changes a minified file, which nobody reads line by line',
  database_seed: 'it changes the data a database is filled with, and a revert does not take back data already loaded',
  project_files_unreadable: 'GC could not read which project files the repository holds',
};

export interface ReviewedFile {
  readonly path: string;
  /** `A` added, `M` modified, `D` deleted, `T` type changed. */
  readonly status: CoverageDiffRecord['status'];
}

export type ReviewedJudgement =
  | { readonly mergeable: true; readonly base: string; readonly head: string; readonly files: readonly ReviewedFile[] }
  | {
    readonly mergeable: false; readonly reason: ReviewedRefusal; readonly path: string | null;
    /** The word in the path that held it, when a word did (sign 1). */
    readonly word?: string;
  };

export interface ReviewedInput {
  /** A repository holding both commits (the lane's repository). */
  readonly repoPath: string;
  /** The merge base of the head with the pull request's target branch. */
  readonly base: string;
  readonly head: string;
  /** The target branch's newest commit, as GitHub reported it with the merge
   * base; null when unknown (needed only when the change holds a merge). */
  readonly target: string | null;
  /** The owner's own paths that always wait (`[merge.wait]`), read like
   * `.gitignore` lines. */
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
  'package.json', 'npm-shrinkwrap.json', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
  'deno.json', 'deno.jsonc', 'deno.lock', 'bower.json', 'jsr.json', 'import_map.json', 'bunfig.toml',
  'go.mod', 'go.sum', 'go.work', 'go.work.sum', 'pipfile', 'pipfile.lock', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'pdm.lock',
  'pixi.toml', 'pixi.lock', 'setup.cfg', 'environment.yml', 'environment.yaml', 'gemfile', 'gemfile.lock', 'gems.rb', 'gems.locked',
  'composer.json', 'composer.lock', 'mix.exs', 'mix.lock', 'rebar.config', 'rebar.lock', 'gleam.toml', 'manifest.toml', 'pubspec.yaml',
  'pubspec.lock', 'package.swift', 'package.resolved', 'podfile', 'podfile.lock', 'cartfile', 'cartfile.resolved', 'build.gradle',
  'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradle-wrapper.properties', 'libs.versions.toml',
  'gradle.lockfile', 'pom.xml', 'build.sbt', 'packages.config', 'packages.lock.json', 'directory.packages.props', 'directory.build.props',
  'directory.build.targets', 'global.json', 'nuget.config', 'vcpkg.json', 'conanfile.txt', 'conanfile.py', 'conan.lock', 'flake.nix',
  'flake.lock', 'default.nix', 'shell.nix', 'cabal.project', 'stack.yaml', 'package.yaml', 'dune-project', 'project.toml', 'description',
  'elm.json', 'shard.yml', 'shard.lock', 'build.zig', 'build.zig.zon', 'cmakelists.txt', 'meson.build', 'module.bazel', 'workspace',
  'workspace.bazel', 'build.bazel', 'build', 'cargo.toml', 'cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', 'requirements.txt',
  'constraints.txt',
]);
/** Dependency families by extension (`App.csproj`, `app.gemspec`, `x.lock`). */
const DEPENDENCY_EXTENSIONS: ReadonlySet<string> = new Set([
  'csproj', 'fsproj', 'vbproj', 'nuspec', 'gemspec', 'cabal', 'opam', 'nimble', 'podspec', 'lock', 'lockb', 'lockfile',
]);
/** Folders that hold other people's code, committed. */
const VENDOR_FOLDERS: ReadonlySet<string> = new Set(['vendor', 'node_modules', 'third_party', 'third-party', 'thirdparty', 'bower_components']);
/** pip's requirement files by name start (`requirements-dev.txt`,
 * `constraints.in`), and in a `requirements/` folder. */
const REQUIREMENT_PREFIXES: readonly string[] = ['requirements', 'constraints'];
const REQUIREMENT_EXTENSIONS: ReadonlySet<string> = new Set(['txt', 'in']);

/** What deploys or runs the project elsewhere, by exact folded name. */
const DEPLOY_NAMES: ReadonlySet<string> = new Set([
  'procfile', 'app.yaml', 'app.yml', 'fly.toml', 'vercel.json', 'netlify.toml', 'render.yaml', 'railway.json', 'railway.toml',
  'serverless.yml', 'serverless.yaml', 'wrangler.toml', 'wrangler.json', 'wrangler.jsonc', 'firebase.json', 'amplify.yml',
  'appspec.yml', 'appspec.yaml', 'skaffold.yaml', 'tiltfile', 'chart.yaml', 'kustomization.yaml', 'kustomization.yml',
  'pulumi.yaml', 'pulumi.yml', 'cdk.json', 'samconfig.toml', 'template.yaml', 'template.yml', 'heroku.yml', 'nixpacks.toml',
  'captain-definition', 'docker-bake.hcl', 'earthfile', 'containerfile', 'dockerfile', 'compose.yml', 'compose.yaml', 'runtime.txt',
  'capfile', 'deliverfile', 'appfile', 'goreleaser.yaml', 'goreleaser.yml',
]);
/** What deploys, by folded name start (`Dockerfile.prod`,
 * `docker-compose.override.yml`, `Pulumi.dev.yaml`). */
const DEPLOY_PREFIXES: readonly string[] = ['dockerfile', 'containerfile', 'docker-compose', 'compose.', 'pulumi.'];
const DEPLOY_EXTENSIONS: ReadonlySet<string> = new Set(['tf', 'tofu', 'tfvars', 'tfstate', 'hcl', 'dockerfile', 'nomad', 'bicep']);
/** Top-level folders whose files deploy or provision. Deeper, such a name
 * is often ordinary code (`src/infrastructure/`, `components/charts/`). */
const DEPLOY_FOLDERS: ReadonlySet<string> = new Set([
  'deploy', 'deploys', 'deployment', 'deployments', 'infra', 'infrastructure', 'terraform', 'helm', 'charts', 'k8s', 'kubernetes',
  'kustomize', 'ansible', 'pulumi', 'provisioning', 'cdk',
]);
/** Words in a script's name that mark a deploy or release script, as whole
 * words (`deploy.sh`, `do-release.ts`), never inside another word
 * (`publisher.ts`). They count in a shell script anywhere, and in any code
 * under a folder of scripts; elsewhere `publishEvent.ts` is ordinary code. */
const DEPLOY_WORDS: ReadonlySet<string> = new Set(['deploy', 'deploys', 'release', 'releases', 'publish', 'provision', 'rollout']);
const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'tcsh', 'ps1', 'psm1', 'bat', 'cmd']);
const SCRIPT_FOLDERS: ReadonlySet<string> = new Set(['scripts', 'script', 'bin', 'tools', 'tool', 'ops', 'deploy', 'deploys', 'deployment', 'deployments']);

/** A file name's words: split at punctuation and at a lower-to-upper case
 * change, then folded. */
function nameWords(name: string): readonly string[] {
  return name.split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u).filter((word) => word !== '').map(folded);
}

/**
 * Review round 2 (what waits), sign 1: words in a path that name a file's
 * job, whatever its extension. A folder or file name is split into words at
 * every character that is not a letter (`-`, `_`, `.`, digits) and at
 * capitals (`deployTarget`, `CIBuild`); any of these words holds the file,
 * for the reason it names. Documents (`.md`, `.markdown`) are exempt: they
 * run nothing. No list can know every project: `[merge.wait]` adds the rest.
 */
const JOB_WORDS: ReadonlyMap<string, ReviewedRefusal> = new Map<string, ReviewedRefusal>([
  ...[
    'deploy', 'deploys', 'deployment', 'deployments', 'release', 'releases', 'publish', 'infra', 'infrastructure', 'terraform', 'pulumi',
    'cdk', 'helm', 'serverless',
  ].map((word): [string, ReviewedRefusal] => [word, 'deploy_or_infrastructure']),
  ...['migrate', 'migration', 'migrations', 'evolutions'].map((word): [string, ReviewedRefusal] => [word, 'migration']),
  ...['settings', 'config', 'configs', 'configuration', 'environments', 'secrets', 'credentials']
    .map((word): [string, ReviewedRefusal] => [word, 'settings_or_data']),
  ['requirements', 'dependencies'],
  ['ci', 'ci_configuration'],
]);
/** Which job a path's words name first, when they name several. */
const JOB_WORD_ORDER: readonly ReviewedRefusal[] = ['deploy_or_infrastructure', 'migration', 'ci_configuration', 'dependencies', 'settings_or_data'];
/** What each job word names, in the owner's words (round 3, point 5). */
const JOB_WORD_PHRASES: Readonly<Record<string, string>> = {
  deploy: 'a deployment', deploys: 'a deployment', deployment: 'a deployment', deployments: 'a deployment',
  release: 'a release', releases: 'a release', publish: 'publishing', infra: 'infrastructure', infrastructure: 'infrastructure',
  terraform: 'Terraform', pulumi: 'Pulumi', cdk: 'CDK', helm: 'Helm', serverless: 'Serverless',
  migrate: 'a migration', migration: 'a migration', migrations: 'a migration', evolutions: 'database evolutions',
  settings: 'settings', config: 'configuration', configs: 'configuration', configuration: 'configuration',
  environments: 'environments', secrets: 'secrets', credentials: 'credentials', requirements: 'requirements', ci: 'CI',
};
/** What a file of each job may do, after the word that named it. */
const JOB_WORD_RISK: Readonly<Partial<Record<ReviewedRefusal, string>>> = {
  deploy_or_infrastructure: 'change how the project is deployed or run elsewhere, and a revert does not undo a deploy',
  migration: 'change a database, and a revert does not undo a migration that ran',
  ci_configuration: 'change how CI runs, and CI decides what counts as green',
  dependencies: 'change the project\'s dependencies, which bring in code Perkins does not see',
  settings_or_data: 'change the settings the project runs with',
};

/** Why a refused change waits, in the owner's words: a word in the path that
 * held it is named (round 3, point 5). */
export function reviewedRefusalWhy(judgement: { readonly reason: ReviewedRefusal; readonly word?: string }): string {
  const phrase = judgement.word === undefined ? undefined : JOB_WORD_PHRASES[judgement.word];
  const risk = JOB_WORD_RISK[judgement.reason];
  if (phrase === undefined || risk === undefined) return REVIEWED_REFUSAL_TEXT[judgement.reason];
  return `its path names ${phrase}, so it may ${risk}`;
}

/** What holds one path, and the word that did when a word did. */
export interface ReviewedPathHold {
  readonly reason: ReviewedRefusal;
  readonly word?: string;
}
/** Documents the job words do not hold. */
const WORD_EXEMPT_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown']);

/** Every word of every folder and file name in a path, folded. */
function pathWords(path: string): readonly string[] {
  return path.split('/').flatMap((segment) => segment
    .split(/[^\p{L}]+|(?<=\p{Ll})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u)
    .filter((word) => word !== '')
    .map(folded));
}

/** Sign 3: a project file whose folder holds what it runs (CDK, Pulumi,
 * Helm: the whole folder), by folded name. */
const PROJECT_FOLDER_FILES: ReadonlySet<string> = new Set(['cdk.json', 'cdktf.json', 'cdk8s.yaml', 'pulumi.yaml', 'pulumi.yml', 'chart.yaml']);
/** Capistrano's `Capfile` runs `config/deploy*` and `lib/capistrano/` beside it. */
const CAPISTRANO_FILE = 'capfile';
const CAPISTRANO_RUNS: readonly string[] = ['config/deploy', 'lib/capistrano/'];
/** Project files of their own, whatever their extension. */
const PROJECT_FILE_PREFIXES: readonly string[] = ['serverless.', 'sst.config.'];
/** Amplify Gen 2 keeps a project's infrastructure as code in `amplify/`. */
const INFRASTRUCTURE_FOLDERS: ReadonlySet<string> = new Set(['amplify']);
/** Sign 4: build code, by folders named exactly so and by name. sbt's
 * `project/` counts beside a `build.sbt`. */
const BUILD_FOLDERS: ReadonlySet<string> = new Set(['buildsrc', 'build', 'build-logic', 'xtask']);
const BUILD_NAMES: ReadonlySet<string> = new Set(['meson_options.txt', 'meson.options', 'configure']);
const BUILD_NAME_PREFIXES: readonly string[] = ['magefile.', 'configure.'];
/** Leiningen's project file names a Clojure project's dependencies. */
const EXTRA_DEPENDENCY_NAMES: ReadonlySet<string> = new Set(['project.clj']);
/** Database seeds: `seeds` or `fixtures` under `db/` (`db/seeds.rb` too). */
const SEED_STEMS: ReadonlySet<string> = new Set(['seeds', 'fixtures']);
const SBT_BUILD = 'build.sbt';
/** Sign 2: SQL waits everywhere. */
const SQL_EXTENSIONS: ReadonlySet<string> = new Set(['sql']);
/** Sign 5: minified files nobody reads. */
const MINIFIED_SUFFIXES: readonly string[] = ['.min.js', '.min.mjs', '.min.cjs', '.min.css'];

/** The folded names directly in a folder of the tree at the change's head
 * (`''` is the top), for the project-file signs. */
export type ProjectTree = (folder: string) => ReadonlySet<string>;
const NO_TREE: ProjectTree = () => new Set();

/** Folders that hold database migrations, and schema files. Liquibase's
 * `changelog` counts under a `db` or `database` folder (Spring Boot's
 * `db/changelog/`); elsewhere it is often a page or a document. */
const MIGRATION_FOLDERS: ReadonlySet<string> = new Set(['migrations', 'migration', 'migrate', 'alembic', 'flyway', 'liquibase']);
const CHANGELOG_FOLDERS: ReadonlySet<string> = new Set(['changelog', 'changelogs']);
const DATABASE_FOLDERS: ReadonlySet<string> = new Set(['db', 'database']);
const SCHEMA_NAMES: ReadonlySet<string> = new Set(['schema.prisma', 'schema.rb', 'structure.sql', 'schema.sql']);

/** Build, test and lint configuration the #702 rules do not name. */
const EXTRA_CONFIG_STEMS: ReadonlySet<string> = new Set([
  'tsconfig', 'jsconfig', 'biome', 'tox', 'pytest', 'mypy', 'ruff', 'phpunit', 'phpstan', 'psalm', 'turbo', 'nx', 'lerna', 'rush',
  'angular', 'taskfile', 'noxfile', 'karma', 'jest', 'vitest', 'playwright', 'cypress', 'babel', 'rollup', 'webpack', 'vite',
  'eslint', 'prettier', 'stylelint', 'commitlint', 'lint-staged', 'renovate', 'dependabot', 'codecov', 'sonar-project',
]);

// ------------------------------------------------------------------
// Kinds of file that can merge
// ------------------------------------------------------------------

/** Languages that build rather than run: what they hold is build
 * configuration, which waits. A `.psd1` is a PowerShell module's manifest. */
const BUILD_LANGUAGE_EXTENSIONS: ReadonlySet<string> = new Set(['gradle', 'kts', 'cmake', 'mk', 'bzl', 'nix', 'sbt', 'groovy', 'wasm', 'psd1']);
/** Source code: #702's code languages less the build ones, and more. */
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...[...CODE_EXTENSIONS].filter((extension) => !BUILD_LANGUAGE_EXTENSIONS.has(extension)),
  'pyx', 'pxd', 'coffee', 'purs', 'rkt', 'el', 'lisp', 'fsi', 'hx', 'd', 'f90', 'pas', 'v', 'sv', 'vhd', 'vhdl', 'asm', 's', 'sol',
  'gd', 'proto', 'graphql', 'gql', 'glsl', 'hlsl', 'wgsl', 'frag', 'vert', 'metal', 'cu', 'odin', 'vala',
]);
/** Style sheets, pages and page templates (SVG is a page of markup Perkins
 * reads as text). */
const PAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'css', 'scss', 'sass', 'less', 'styl', 'pcss', 'html', 'htm', 'xhtml', 'svg', 'mdx', 'hbs', 'handlebars', 'mustache', 'ejs', 'erb',
  'jinja', 'jinja2', 'j2', 'njk', 'liquid', 'twig', 'pug', 'jade', 'haml', 'slim', 'tmpl', 'tpl', 'gohtml', 'cshtml', 'razor', 'jsp',
  'heex', 'eex', 'leex', 'mjml', 'vm',
]);
/** What a template may render without becoming a settings file:
 * `index.html.erb` is a page, `database.yml.erb` is settings. */
const RENDERED_PAGE_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm', 'xhtml', 'svg', 'css', 'js', 'txt', 'md', 'text']);
/** Translation catalogs by extension, and JSON or YAML in a folder of them. */
const TRANSLATION_EXTENSIONS: ReadonlySet<string> = new Set(['po', 'strings', 'arb', 'ftl']);
const TRANSLATION_DATA_EXTENSIONS: ReadonlySet<string> = new Set(['json', 'yaml', 'yml']);
const TRANSLATION_FOLDERS: ReadonlySet<string> = new Set(['locales', 'locale', 'i18n', 'lang', 'translations']);
/** Documents. */
const DOCUMENT_KIND_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown', 'txt', 'rst', 'adoc', 'asciidoc', 'org']);
/** Pictures Perkins can see. Other pictures (`.ico`, `.bmp`, `.avif`) are
 * binaries he cannot read, and wait. */
const PICTURE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
/** Binary formats Perkins cannot read, named so by their extension:
 * other pictures, models, fonts, sound, video, archives and programs. */
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  'ico', 'bmp', 'avif', 'tif', 'tiff', 'heic', 'psd', 'glb', 'fbx', 'blend', 'ttf', 'otf', 'woff', 'woff2', 'mp3', 'wav', 'ogg', 'flac',
  'mp4', 'mov', 'webm', 'zip', 'gz', 'tgz', 'jar', 'war', 'dll', 'so', 'dylib', 'exe', 'bin', 'pdf', 'wasm',
]);
/** Test folders (#702's): `test/`, `tests/` or `spec/` at the top,
 * `src/test/`, or `__tests__/` anywhere; and the fixture folders inside one,
 * whose files are data the tests read. A `__snapshots__/` folder holds
 * what tests expect, wherever it is. */
const TOP_TEST_FOLDERS: ReadonlySet<string> = new Set(['test', 'tests', 'spec']);
const FIXTURE_FOLDERS: ReadonlySet<string> = new Set(['fixtures', '__fixtures__', '__snapshots__', 'testdata']);
const SNAPSHOT_FOLDER = '__snapshots__';

/** The kinds of file that can merge once Perkins passed them. */
export type ReviewedKind = 'source' | 'page' | 'translation' | 'document' | 'picture' | 'test_data';

function isTestData(folders: readonly string[]): boolean {
  if (folders.includes(SNAPSHOT_FOLDER)) return true;
  let depth = -1;
  if (folders.length >= 1 && TOP_TEST_FOLDERS.has(folders[0]!)) depth = 1;
  else if (folders.length >= 2 && folders[0] === 'src' && folders[1] === 'test') depth = 2;
  else if (folders.includes('__tests__')) depth = folders.indexOf('__tests__') + 1;
  return depth >= 0 && folders.slice(depth).some((folder) => FIXTURE_FOLDERS.has(folder));
}

/**
 * The kind of a file by its name and place, or null when it is none of the
 * kinds that merge: settings and data (JSON, YAML, TOML, XML, properties,
 * INI), a file with no extension, or one GC does not know.
 */
export function reviewedKind(path: string): ReviewedKind | null {
  const segments = path.split('/');
  const name = folded(segments.at(-1)!);
  const folders = segments.slice(0, -1).map(folded);
  const extension = extensionOf(name);
  if (isTestData(folders)) return 'test_data';
  if (SOURCE_EXTENSIONS.has(extension)) return 'source';
  if (PAGE_EXTENSIONS.has(extension)) {
    const parts = name.split('.');
    const inner = parts.length > 2 ? parts.at(-2)! : null;
    return inner === null || RENDERED_PAGE_EXTENSIONS.has(inner) ? 'page' : null;
  }
  if (TRANSLATION_EXTENSIONS.has(extension)) return 'translation';
  if (TRANSLATION_DATA_EXTENSIONS.has(extension) && folders.some((folder) => TRANSLATION_FOLDERS.has(folder))) return 'translation';
  if (DOCUMENT_KIND_EXTENSIONS.has(extension)) return 'document';
  if (PICTURE_EXTENSIONS.has(extension)) return 'picture';
  return null;
}

// ------------------------------------------------------------------
// What waits although its kind could merge
// ------------------------------------------------------------------

function isCiPath(path: string, segments: readonly string[], name: string): boolean {
  const lower = folded(path);
  if (CI_HIDDEN.some((prefix) => lower.startsWith(prefix))) return true;
  if (segments.length > 1 && CI_FOLDERS.has(folded(segments[0]!))) return true;
  return CI_NAMES.has(name);
}

function isAgentPath(path: string, segments: readonly string[], name: string): boolean {
  if (startsInstructionImports(path) || AGENT_HIDDEN_FILES.has(name)) return true;
  return segments.slice(0, -1).some((segment) => AGENT_HIDDEN_FOLDERS.has(folded(segment)));
}

function isDependencyPath(folders: readonly string[], name: string, extension: string, kind: ReviewedKind | null): boolean {
  if (folders.some((folder) => VENDOR_FOLDERS.has(folder))) return true;
  if (DEPENDENCY_NAMES.has(name) || DEPENDENCY_EXTENSIONS.has(extension)) return true;
  if (name.endsWith('-lock.json') || name.endsWith('-lock.yaml') || name.endsWith('.lock.json')) return true;
  if (!REQUIREMENT_EXTENSIONS.has(extension) || kind === 'source') return false;
  return REQUIREMENT_PREFIXES.some((prefix) => name.startsWith(prefix)) || folders.at(-1) === 'requirements';
}

function isDeployPath(folders: readonly string[], name: string, extension: string, kind: ReviewedKind | null): boolean {
  if (DEPLOY_NAMES.has(name) || DEPLOY_EXTENSIONS.has(extension) || name.endsWith('.tf.json')) return true;
  // A document or a picture deploys nothing, wherever it is.
  if (kind === 'document' || kind === 'picture') return false;
  if (DEPLOY_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  if (folders.length > 0 && DEPLOY_FOLDERS.has(folders[0]!)) return true;
  const script = SCRIPT_EXTENSIONS.has(extension) || folders.some((folder) => SCRIPT_FOLDERS.has(folder));
  return script && nameWords(name).some((word) => DEPLOY_WORDS.has(word));
}

function isMigrationPath(folders: readonly string[], name: string, kind: ReviewedKind | null): boolean {
  if (SCHEMA_NAMES.has(name)) return true;
  if (kind === 'document' || kind === 'picture') return false;
  return folders.some((folder, index) => MIGRATION_FOLDERS.has(folder)
    || (CHANGELOG_FOLDERS.has(folder) && index > 0 && DATABASE_FOLDERS.has(folders[index - 1]!)));
}

function isConfigPath(path: string, name: string, kind: ReviewedKind | null): boolean {
  if (kind === 'document' || kind === 'picture') return false;
  return isBuildOrConfigName(path) || EXTRA_CONFIG_STEMS.has(stemOf(name));
}

/** Signs 3 and 4 that need the tree: what a project file in one of the
 * path's folders runs, and sbt's build code. */
function projectRefusal(path: string, tree: ProjectTree, document: boolean): ReviewedRefusal | null {
  const segments = path.split('/');
  for (let depth = 0; depth < segments.length; depth += 1) {
    const folder = segments.slice(0, depth).join('/');
    const names = tree(folder);
    if (names.size === 0) continue;
    const below = folded(segments.slice(depth).join('/'));
    if (!document && [...PROJECT_FOLDER_FILES].some((name) => names.has(name))) return 'deploy_or_infrastructure';
    if (names.has(CAPISTRANO_FILE) && CAPISTRANO_RUNS.some((start) => below.startsWith(start))) return 'deploy_or_infrastructure';
    if (names.has(SBT_BUILD) && below.startsWith('project/')) return 'build_or_config_file';
  }
  return null;
}

/** Signs 1, 2, 4 and 5 that the path alone answers, judged before the kind:
 * a file's job holds it whatever its extension. */
function jobRefusal(path: string, folders: readonly string[], name: string, extension: string): ReviewedPathHold | null {
  if (SQL_EXTENSIONS.has(extension)) return { reason: 'sql_file' };
  if (SCRIPT_EXTENSIONS.has(extension)) return { reason: 'script_file' };
  if (PROJECT_FILE_PREFIXES.some((prefix) => name.startsWith(prefix)) || folders.some((folder) => INFRASTRUCTURE_FOLDERS.has(folder))) {
    return { reason: 'deploy_or_infrastructure' };
  }
  if (BUILD_LANGUAGE_EXTENSIONS.has(extension) || BUILD_NAMES.has(name) || BUILD_NAME_PREFIXES.some((prefix) => name.startsWith(prefix))
    || folders.some((folder) => BUILD_FOLDERS.has(folder))) {
    return { reason: 'build_or_config_file' };
  }
  if (EXTRA_DEPENDENCY_NAMES.has(name)) return { reason: 'dependencies' };
  const seed = [...folders.slice(1), stemOf(name)].findIndex((part) => SEED_STEMS.has(part));
  if (seed !== -1 && folders.slice(0, seed + 1).some((folder) => DATABASE_FOLDERS.has(folder))) return { reason: 'database_seed' };
  if (MINIFIED_SUFFIXES.some((suffix) => name.endsWith(suffix))) return { reason: 'minified_file' };
  if (WORD_EXEMPT_EXTENSIONS.has(extension)) return null;
  // The most telling job names the reason (`config/deploy.rb` deploys), and
  // the first word in the path for that job names it to the owner.
  const words = pathWords(path);
  const reason = JOB_WORD_ORDER.find((job) => words.some((word) => JOB_WORDS.get(word) === job));
  return reason === undefined ? null : { reason, word: words.find((word) => JOB_WORDS.get(word) === reason)! };
}

/**
 * Why one changed path waits for the owner, or null when Perkins's review
 * is enough. A file merges only when it is of a kind that can
 * ({@link reviewedKind}) and no rule of place or name holds it; the first
 * rule that holds it names the reason. `ownerWait` is the repository's
 * `[merge.wait]` list. Binaries are judged from the commits, not here.
 */
export function reviewedPathRefusal(
  record: Pick<CoverageDiffRecord, 'path' | 'oldMode' | 'newMode'>,
  ownerWait: readonly string[],
  tree: ProjectTree = NO_TREE,
): ReviewedRefusal | null {
  return reviewedPathHold(record, ownerWait, tree)?.reason ?? null;
}

/** {@link reviewedPathRefusal}, with the word that held the path when a word did. */
export function reviewedPathHold(
  record: Pick<CoverageDiffRecord, 'path' | 'oldMode' | 'newMode'>,
  ownerWait: readonly string[],
  tree: ProjectTree = NO_TREE,
): ReviewedPathHold | null {
  const { path } = record;
  // Whatever sign held it, a word in the path naming the same job is named.
  const hold = (reason: ReviewedRefusal): ReviewedPathHold => {
    const word = pathWords(path).find((candidate) => JOB_WORDS.get(candidate) === reason);
    return word === undefined ? { reason } : { reason, word };
  };
  const segments = path.split('/');
  const folders = segments.slice(0, -1).map(folded);
  const name = folded(baseName(path));
  const extension = extensionOf(name);
  const kind = reviewedKind(path);
  if (isGruCommandPath(path)) return hold('gru_command_changed');
  if (mergeWaitMatch(ownerWait, path) !== null) return hold('owner_wait_path');
  if (isCiPath(path, segments, name)) return hold('ci_configuration');
  if (isAgentPath(path, segments, name)) return hold('agent_instructions');
  if (segments.some((segment) => segment.startsWith('.'))) return hold('hidden_path');
  if ([record.oldMode, record.newMode].some((mode) => mode === '120000' || mode === '160000')) return hold('not_a_plain_file');
  if (OWNER_AND_HOOK_NAMES.has(name)) return hold('code_owners_or_hooks');
  if (isDependencyPath(folders, name, extension, kind)) return hold('dependencies');
  if (isDeployPath(folders, name, extension, kind)) return hold('deploy_or_infrastructure');
  if (isMigrationPath(folders, name, kind)) return hold('migration');
  if (isConfigPath(path, name, kind)) return hold('build_or_config_file');
  // A file's job first, for every extension; its kind only after.
  const job = jobRefusal(path, folders, name, extension);
  if (job !== null) return job;
  const project = projectRefusal(path, tree, WORD_EXEMPT_EXTENSIONS.has(extension));
  if (project !== null) return hold(project);
  if (testStanding(path) === 'test_setup_file') return hold('test_setup_file');
  if (kind === null) return hold(BINARY_EXTENSIONS.has(extension) ? 'binary_file' : 'settings_or_data');
  return null;
}

// ------------------------------------------------------------------
// Binary files, Git LFS pointers included
// ------------------------------------------------------------------

/** A Git LFS pointer: what git stores for a file LFS keeps elsewhere. Git
 * reads it as text, and Perkins sees `oid sha256:…`, never the file. */
const LFS_POINTER_START = 'version https://git-lfs.github.com/spec/';
const LFS_POINTER_MAX_BYTES = 1024;

/** The changed paths git reads as binary, and the text files that are Git
 * LFS pointers at `head`; null when git cannot say. */
function binaryPaths(
  read: CarryRead,
  base: string,
  head: string,
  delta: readonly CoverageDiffRecord[],
): { readonly binary: ReadonlySet<string>; readonly pointers: ReadonlySet<string> } | null {
  const result = read(['diff-tree', '-r', '-z', '--numstat', '--no-renames', '--no-commit-id', '--ignore-submodules=none', base, head, '--']);
  if (result.status !== 0 || result.overflow) return null;
  const binary = new Set<string>();
  for (const entry of result.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const parsed = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/u.exec(entry);
    if (parsed === null) return null;
    if (parsed[1] === '-' && parsed[2] === '-') binary.add(parsed[3]!);
  }
  const pointers = new Set<string>();
  const present = delta.filter((record) => record.status !== 'D' && !binary.has(record.path)).map((record) => record.path);
  if (present.length === 0) return { binary, pointers };
  // One listing gives each file's size; only a small one can be a pointer.
  const listing = read(['--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', '--full-tree', head, '--', ...present]);
  if (listing.status !== 0 || listing.overflow) return null;
  for (const entry of listing.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const parsed = /^\d{6} (\w+) ([0-9a-f]+) +(-|\d+)\t([\s\S]+)$/u.exec(entry);
    if (parsed === null) return null;
    if (parsed[1] !== 'blob' || parsed[3] === '-' || Number(parsed[3]) > LFS_POINTER_MAX_BYTES) continue;
    const blob = read(['cat-file', 'blob', parsed[2]!]);
    if (blob.status !== 0 || blob.overflow) return null;
    if (blob.stdout.toString('utf-8').startsWith(LFS_POINTER_START)) pointers.add(parsed[4]!);
  }
  return { binary, pointers };
}

/** The names directly in each folder above a changed path, at `head`, in
 * one listing; null when git cannot say. */
function projectTree(read: CarryRead, head: string, delta: readonly CoverageDiffRecord[]): ProjectTree | null {
  const folders = new Set<string>();
  for (const record of delta) {
    const segments = record.path.split('/');
    for (let depth = 1; depth < segments.length; depth += 1) folders.add(`${segments.slice(0, depth).join('/')}/`);
  }
  const listing = read(['ls-tree', '-z', '--name-only', '--full-tree', head, '--', '.', ...[...folders].map((folder) => `:(literal)${folder}`)]);
  if (listing.status !== 0 || listing.overflow) return null;
  const names = new Map<string, Set<string>>();
  for (const entry of listing.stdout.toString('utf-8').split('\0')) {
    if (entry === '') continue;
    const cut = entry.lastIndexOf('/');
    const folder = cut < 0 ? '' : entry.slice(0, cut);
    const set = names.get(folder) ?? new Set<string>();
    set.add(folded(entry.slice(cut + 1)));
    names.set(folder, set);
  }
  return (folder) => names.get(folder) ?? new Set();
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

/**
 * The judgement with a reader the caller holds (the store's own, or one a
 * test wraps to make a git question fail). {@link judgeReviewedChange} is
 * the one production caller.
 */
export function judgeReviewedWith(read: CarryRead, input: ReviewedInput, deadline: CarryDeadline): ReviewedJudgement {
  const refuse = (reason: ReviewedRefusal, path: string | null = null, word?: string): ReviewedJudgement =>
    ({ mergeable: false, reason, path, ...(word !== undefined ? { word } : {}) });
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
  const tree = projectTree(read, head, delta);
  if (tree === null) return refuse('project_files_unreadable');
  for (const record of delta) {
    deadline.check();
    const held = reviewedPathHold(record, input.ownerWait, tree);
    if (held !== null) return refuse(held.reason, record.path, held.word);
  }
  const found = binaryPaths(read, base, head, delta);
  if (found === null) return refuse('binary_unreadable');
  for (const record of delta) {
    if (record.status === 'D') continue;
    // A pointer waits whatever its name: Perkins saw `oid sha256:…`.
    if (found.pointers.has(record.path)) return refuse('binary_file', record.path);
    if (found.binary.has(record.path) && reviewedKind(record.path) !== 'picture') return refuse('binary_file', record.path);
  }
  // Raw HTML in a document holds nothing here (owner ruling): Perkins read
  // the change, unlike a low-risk merge, which reads documents line by line.
  // A file an instruction file imports with `@path` is read as instructions
  // (#702's walk): only a change that passed every other rule pays for it.
  const imported = instructionImportsAt(read, base, deadline.check);
  if (imported === null) return refuse('instruction_imports_unreadable');
  const instruction = delta.find((record) => imported.has(foldedPath(record.path)));
  if (instruction !== undefined) return refuse('agent_instructions', instruction.path);
  return { mergeable: true, base, head, files: delta.map((record) => ({ path: record.path, status: record.status })) };
}



/**
 * Judge whether Perkins's review is enough for `base..head` in a
 * `"reviewed"` repository: every changed file is of a kind that can merge,
 * and nothing in it is on the list that always waits. One deadline covers
 * every git call; it runs synchronously. The owner's patterns must already
 * be valid (the config checks them at load).
 */
export function judgeReviewedChange(input: ReviewedInput): ReviewedJudgement {
  const deadline = carryDeadline(input.deadlineMs ?? COVERAGE_CARRY_DEADLINE_MS, input.now ?? Date.now);
  try {
    const store = carryStore(input.repoPath, deadline);
    if (typeof store === 'string') return { mergeable: false, reason: store, path: null };
    return judgeReviewedWith(store.read, input, deadline);
  } catch (error) {
    if (error instanceof CoverageDeadlineError) return { mergeable: false, reason: 'deadline_exceeded', path: null };
    throw error;
  }
}
