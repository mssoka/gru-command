import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  judgeReviewedChange,
  judgeReviewedWith,
  reviewedKind,
  reviewedPathRefusal,
  reviewedRefusalWhy,
  type ReviewedJudgement,
  type ReviewedRefusal,
} from '../src/dispatch/reviewed-change.js';
import { carryDeadline, carryStore, type CarryRead } from '../src/dispatch/review-source.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * Issue #712: what a `"reviewed"` repository merges by itself once Perkins
 * passed it, and what always waits for the owner. Real git histories; each
 * class that waits has a near miss that merges, and names that could be
 * either wait.
 */

const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

/** Write (a string or bytes) or delete (null) files, then commit. */
function commit(repo: FixtureRepo, files: Readonly<Record<string, string | Buffer | null>>, message = 'change'): string {
  const written: string[] = [];
  const removed: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) {
      removed.push(rel);
      continue;
    }
    mkdirSync(dirname(join(repo.path, rel)), { recursive: true });
    writeFileSync(join(repo.path, rel), content);
    written.push(rel);
  }
  if (written.length > 0) repo.git(['add', '--', ...written]);
  if (removed.length > 0) repo.git(['rm', '--quiet', '--', ...removed]);
  repo.git([...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', message]);
  return repo.git(['rev-parse', 'HEAD']);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00]);
const BLOB = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x00, 0xff, 0xfe]);

/** A repository with code, documentation, tests and agent instructions. */
function fixture(): { readonly repo: FixtureRepo; readonly base: string } {
  const repo = makeFixtureRepo('reviewed-app');
  repos.push(repo);
  const base = commit(repo, {
    'README.md': '# App\n',
    'src/app.ts': 'export const answer = 42;\n',
    'src/AGENTS.md': 'Keep functions small.\n',
    'test/app.test.ts': "test('answers', () => {});\n",
    'assets/old.bin': BLOB,
    'config/old.json': '{}\n',
  }, 'base');
  return { repo, base };
}

function judge(repo: FixtureRepo, base: string, head: string, ownerWait: readonly string[] = []): ReviewedJudgement {
  return judgeReviewedChange({ repoPath: repo.path, base, head, target: null, ownerWait });
}

/** The judgement of one change made on the fixture's base. */
function changed(files: Readonly<Record<string, string | Buffer | null>>, ownerWait: readonly string[] = []): ReviewedJudgement {
  const { repo, base } = fixture();
  return judge(repo, base, commit(repo, files), ownerWait);
}

function refusal(judgement: ReviewedJudgement): ReviewedRefusal | null {
  return judgement.mergeable ? null : judgement.reason;
}

/** What one path alone is judged by name. */
function byName(path: string): ReviewedRefusal | null {
  return reviewedPathRefusal({ path, oldMode: '100644', newMode: '100644' }, []);
}

describe('code Perkins read merges', () => {
  it('changed, added, deleted and executable code, tests, pages, translations, documents, pictures and test data', () => {
    const { repo, base } = fixture();
    writeFileSync(join(repo.path, 'scripts-run.ts'), 'console.log(1);\n');
    repo.git(['add', 'scripts-run.ts']);
    chmodSync(join(repo.path, 'scripts-run.ts'), 0o755);
    repo.git(['add', 'scripts-run.ts']);
    const head = commit(repo, {
      'src/app.ts': 'export const answer = 43;\n',
      'src/new.ts': 'export const more = 1;\n',
      'test/app.test.ts': null,
      'assets/logo.png': PNG,
      'web/styles/site.scss': 'a { color: red; }\n',
      'web/views/index.html.erb': '<p><%= answer %></p>\n',
      'locales/fr.json': '{"hello": "bonjour"}\n',
      'po/fr.po': 'msgid "hello"\nmsgstr "bonjour"\n',
      'docs/guide.rst': 'Guide\n=====\n',
      'test/fixtures/answer.json': '{"answer": 43}\n',
      'src/__snapshots__/app.test.ts.snap': 'exports[`a`] = `43`;\n',
    });
    const judgement = judge(repo, base, head);
    expect(judgement).toMatchObject({ mergeable: true });
    expect(judgement.mergeable && judgement.files).toEqual(expect.arrayContaining([
      { path: 'src/app.ts', status: 'M' }, { path: 'src/new.ts', status: 'A' }, { path: 'test/app.test.ts', status: 'D' },
      { path: 'assets/logo.png', status: 'A' }, { path: 'scripts-run.ts', status: 'A' }, { path: 'locales/fr.json', status: 'A' },
      { path: 'test/fixtures/answer.json', status: 'A' },
    ]));
  });

  it('only a kind that can merge: settings, data and unknown files wait, deleted ones too', () => {
    const kinds: Readonly<Record<string, ReturnType<typeof reviewedKind>>> = {
      'src/app.ts': 'source', 'lib/shard.go': 'source', 'src/ConstraintSolver.java': 'source', 'web/RequirementsPanel.tsx': 'source',
      'web/blockquote.css': 'page', 'icons/lock.svg': 'page', 'views/index.html.erb': 'page', 'po/fr.po': 'translation',
      'ios/fr.lproj/Localizable.strings': 'translation', 'app/i18n/fr.yaml': 'translation', 'docs/a.md': 'document', 'notes.txt': 'document',
      'img/a.webp': 'picture', 'tests/fixtures/sample.json': 'test_data', 'src/test/resources/testdata/x.xml': 'test_data',
      // Near misses: settings and data outside those places, a template
      // that renders settings, a file with no extension or an unknown one.
      'config/app.json': null, 'src/fr.json': null, 'tests/data/sample.json': null, 'config/database.yml.erb': null, 'bin/run': null,
      'app.properties': null, 'settings.ini': null, 'pom-like.xml': null, 'Assets/Block.prefab': null, 'blocks/block.json': null,
      'img/favicon.ico': null, 'models/ship.glb': null,
    };
    for (const [path, kind] of Object.entries(kinds)) expect([path, reviewedKind(path)]).toEqual([path, kind]);
    for (const path of ['config/app.json', 'blocks/block.json', 'Assets/Block.prefab', 'bin/run']) {
      expect([path, byName(path)]).toEqual([path, 'settings_or_data']);
    }
    // A binary format GC knows by name says so.
    for (const path of ['img/favicon.ico', 'models/ship.glb', 'fonts/a.woff2']) expect([path, byName(path)]).toEqual([path, 'binary_file']);
    for (const path of ['lib/shard.go', 'src/ConstraintSolver.java', 'web/blockquote.css', 'icons/lock.svg']) {
      expect([path, byName(path)]).toEqual([path, null]);
    }
    // Test data counts only inside a test folder: Django's fixtures feed
    // `loaddata` (review round 2).
    expect(byName('app/fixtures/initial.json')).toBe('settings_or_data');
    // A deleted file is judged by its path like any other.
    expect(changed({ 'config/old.json': null })).toMatchObject({ mergeable: false, reason: 'settings_or_data', path: 'config/old.json' });
    expect(changed({ 'assets/old.bin': null })).toMatchObject({ mergeable: false, reason: 'binary_file', path: 'assets/old.bin' });
  });
});

describe('what always waits for the owner', () => {
  it('a path the owner listed in [merge.wait], at any depth and in any case; a path beside it merges', () => {
    expect(changed({ 'Payments/charge.ts': 'x\n' }, ['payments'])).toMatchObject({ mergeable: false, reason: 'owner_wait_path', path: 'Payments/charge.ts' });
    expect(changed({ 'db/queries/x.sql': 'select 1;\n' }, ['*.sql'])).toMatchObject({ mergeable: false, reason: 'owner_wait_path' });
    expect(refusal(changed({ 'src/payments.ts': 'x\n' }, ['payments']))).toBeNull();
  });

  it('CI configuration, in any CI and as a top-level folder', () => {
    for (const path of ['.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'ci/run.sh',
      'src/ci/report.ts', 'tools/runCI.ts']) {
      expect([path, byName(path)]).toEqual([path, 'ci_configuration']);
    }
    // A word that only contains the letters is not the word.
    expect(byName('src/circle.ts')).toBeNull();
  });

  it('agent instructions and their folders', () => {
    for (const path of ['AGENTS.md', 'src/CLAUDE.md', 'WARP.md', 'docs/QWEN.md', '.cursor/rules/style.md', '.claude/settings.json', '.cursorrules', 'docs/copilot-instructions.md', '.mcp.json']) {
      expect([path, byName(path)]).toEqual([path, 'agent_instructions']);
    }
    expect(changed({ 'src/AGENTS.md': 'Keep functions short.\n' })).toMatchObject({ mergeable: false, reason: 'agent_instructions', path: 'src/AGENTS.md' });
  });

  it('a file an instruction file imports with @path waits; raw HTML in a document Perkins read does not', () => {
    const { repo, base } = fixture();
    const importing = commit(repo, { 'CLAUDE.md': 'Read @docs/Style.md first.\n', 'docs/Style.md': 'Use tabs.\n' });
    expect(base).not.toBe(importing);
    const restyled = commit(repo, { 'docs/Style.md': 'Use spaces.\n' });
    expect(judge(repo, importing, restyled)).toMatchObject({ mergeable: false, reason: 'agent_instructions', path: 'docs/Style.md' });
    expect(judge(repo, restyled, commit(repo, { 'docs/other.md': 'Plain words.\n' }))).toMatchObject({ mergeable: true });
    expect(changed({ 'docs/page.md': 'Hello <details><summary>More</summary>Text</details>\n' })).toMatchObject({ mergeable: true });
    expect(changed({ 'README.md': '# App\n\nCompare `a < b`, and see <https://example.com>.\n' })).toMatchObject({ mergeable: true });
  });

  it('hidden paths, links and submodules, owners and hooks', () => {
    expect(byName('.env.example')).toBe('hidden_path');
    expect(byName('config/.secrets.yml')).toBe('hidden_path');
    expect(reviewedPathRefusal({ path: 'src/link.ts', oldMode: '000000', newMode: '120000' }, [])).toBe('not_a_plain_file');
    expect(reviewedPathRefusal({ path: 'lib/sub', oldMode: '160000', newMode: '160000' }, [])).toBe('not_a_plain_file');
    expect(byName('CODEOWNERS')).toBe('code_owners_or_hooks');
    expect(byName('docs/CODEOWNERS')).toBe('code_owners_or_hooks');
    expect(byName('lefthook.yml')).toBe('code_owners_or_hooks');
    const { repo, base } = fixture();
    symlinkSync('app.ts', join(repo.path, 'src/alias.ts'));
    repo.git(['add', 'src/alias.ts']);
    repo.git([...IDENTITY, 'commit', '--quiet', '-m', 'link']);
    expect(judge(repo, base, repo.git(['rev-parse', 'HEAD']))).toMatchObject({ mergeable: false, reason: 'not_a_plain_file', path: 'src/alias.ts' });
  });

  it('dependencies in every language, and their lock files', () => {
    for (const path of [
      'requirements/production.txt', 'gradle/wrapper/gradle-wrapper.properties', 'bower.json', 'pixi.toml', 'jsr.json', 'import_map.json',
      'bunfig.toml', 'rust-toolchain.toml',
      'package.json', 'web/package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
      'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Gemfile', 'Gemfile.lock', 'app.gemspec',
      'pom.xml', 'build.gradle', 'build.gradle.kts', 'gleam.toml', 'manifest.toml', 'mix.exs', 'mix.lock', 'composer.json', 'flake.lock',
      'App.csproj', 'Package.swift', 'pubspec.yaml', 'vendor/github.com/x/y.go', 'third_party/lib.c', 'yarn-lock.yaml',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'dependencies']);
    }
    // pip's requirement files under any name (review round 2, H1).
    for (const path of ['test-requirements.txt', 'dev-requirements.txt', 'requirements_dev.txt', 'src/requirements.py']) {
      expect([path, byName(path)]).toEqual([path, 'dependencies']);
    }
    // A word inside code or prose is no lock file and no requirement list.
    for (const path of ['src/clock.ts', 'docs/locking.md', 'docs/requirements.md', 'lib/shard.go']) {
      expect([path, byName(path)]).toEqual([path, null]);
    }
    // Unity's package manifest waits as settings.
    expect(byName('Packages/manifest.json')).toBe('settings_or_data');
    expect(refusal(changed({ 'package.json': '{}\n' }))).toBe('dependencies');
  });

  it('what deploys or runs elsewhere, by its usual names', () => {
    for (const path of [
      'Dockerfile', 'docker/Dockerfile.prod', 'api.dockerfile', 'docker-compose.yml', 'docker-compose.override.yml', 'compose.yaml', 'main.tf',
      'env/prod.tfvars', 'infra/app.ts', 'terraform/vpc.tf', 'charts/app/values.yaml', 'helm/values.yaml', 'k8s/service.yaml',
      'Procfile', 'fly.toml', 'vercel.json', 'netlify.toml', 'serverless.yml', 'wrangler.toml', 'scripts/deploy.sh', 'scripts/do-release.ts',
      'bin/publish', 'tools/release_notes.py', 'src/deploy.sh', 'infra.tf.json', 'main.tofu', 'goreleaser.yaml', 'fastlane/Deliverfile',
      'Capfile', 'runtime.txt',
      // Its job, whatever the extension (review round 2, H1): Capistrano,
      // PHP Deployer, the Serverless Framework and SST in code.
      'config/deploy.rb', 'config/deploy/production.rb', 'deploy.php', 'serverless.ts', 'src/deployTarget.ts',
      'src/publishEvent.ts', 'memory/release.rs', 'src/infrastructure/repo.py', 'notes/release-plan.txt', 'docs/deploy/diagram.png',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'deploy_or_infrastructure']);
    }
    // SST's project file waits as build configuration, its name says so.
    expect(byName('sst.config.ts')).toBe('build_or_config_file');
    // Kubernetes manifests and a Helm chart anywhere wait as settings.
    expect(byName('manifests/deployment.yaml')).toBe('deploy_or_infrastructure');
    expect(byName('mychart/values.yaml')).toBe('settings_or_data');
    // A deploy word inside another word, in a document, or a deploy folder
    // name below the top is not one.
    for (const path of ['src/pr-media-publisher.ts', 'docs/release-notes.md', 'src/released.ts', 'components/charts/Bar.tsx', 'src/ops/matmul.py', 'deploy/README.md']) {
      expect([path, byName(path)]).toEqual([path, null]);
    }
  });

  it('what a project file in the tree runs: the whole folder for CDK, Pulumi and Helm', () => {
    const tree = (folders: Readonly<Record<string, readonly string[]>>) => (folder: string): ReadonlySet<string> =>
      new Set((folders[folder] ?? []).map((name) => name.toLowerCase()));
    const inTree = (path: string, folders: Readonly<Record<string, readonly string[]>>): ReviewedRefusal | null =>
      reviewedPathRefusal({ path, oldMode: '100644', newMode: '100644' }, [], tree(folders));
    expect(inTree('lib/app-stack.ts', { '': ['cdk.json', 'lib'] })).toBe('deploy_or_infrastructure');
    expect(inTree('stacks/web/index.ts', { stacks: ['Pulumi.yaml', 'web'] })).toBe('deploy_or_infrastructure');
    expect(inTree('mychart/templates/_helpers.tpl', { mychart: ['Chart.yaml', 'templates'] })).toBe('deploy_or_infrastructure');
    expect(inTree('mychart/README.md', { mychart: ['Chart.yaml'] })).toBeNull();
    // CDK for Terraform and cdk8s, like CDK.
    expect(inTree('main.ts', { '': ['cdktf.json', 'main.ts'] })).toBe('deploy_or_infrastructure');
    expect(inTree('k8s-app/main.ts', { 'k8s-app': ['cdk8s.yaml', 'main.ts'] })).toBe('deploy_or_infrastructure');
    expect(inTree('main.ts', { '': ['main.ts'] })).toBeNull();
    // Capistrano runs its tasks beside the Capfile, nothing else there.
    expect(inTree('lib/capistrano/tasks/assets.rake', { '': ['Capfile', 'lib'] })).toBe('deploy_or_infrastructure');
    expect(inTree('lib/app/models.rb', { '': ['Capfile', 'lib'] })).toBeNull();
    // sbt's build code beside a build.sbt; elsewhere `project/` is a folder.
    expect(inTree('project/Dependencies.scala', { '': ['build.sbt', 'project'] })).toBe('build_or_config_file');
    expect(inTree('project/Dependencies.scala', { '': ['project'] })).toBeNull();
    // The same paths with no project file beside them merge.
    expect(inTree('lib/app-stack.ts', { '': ['lib'] })).toBeNull();
    expect(inTree('mychart/templates/_helpers.tpl', { mychart: ['templates'] })).toBe(null);
    // Read from the commits: a CDK app's code waits beside its cdk.json.
    const { repo, base } = fixture();
    const withCdk = commit(repo, { 'infra-app/cdk.json': '{}\n' });
    expect(judge(repo, withCdk, commit(repo, { 'infra-app/lib/stack.ts': 'x\n' }))).toMatchObject({ mergeable: false, path: 'infra-app/lib/stack.ts' });
    expect(judge(repo, base, withCdk)).toMatchObject({ mergeable: false });
    const scala = commit(repo, { 'svc/build.sbt': 'name := "svc"\n' });
    const versions = commit(repo, { 'svc/project/Dependencies.scala': 'object D\n' });
    expect(judge(repo, scala, versions)).toMatchObject({ mergeable: false, reason: 'build_or_config_file', path: 'svc/project/Dependencies.scala' });
    expect(judge(repo, versions, commit(repo, { 'svc/src/Main.scala': 'object Main\n' }))).toMatchObject({ mergeable: true });
  });

  it('build code in folders named build, build-logic and xtask, Mage, configure, Groovy, Leiningen, Amplify and database seeds', () => {
    const held: Readonly<Record<string, ReviewedRefusal>> = {
      'build-logic/convention/src/main/kotlin/AndroidApplicationConventionPlugin.kt': 'build_or_config_file',
      'build/lib/compilation.ts': 'build_or_config_file',
      'Tools/build/freeze_modules.py': 'build_or_config_file',
      'xtask/src/dist.rs': 'build_or_config_file',
      'magefile.go': 'build_or_config_file',
      'configure': 'build_or_config_file',
      'configure.py': 'build_or_config_file',
      'vars/buildPlugin.groovy': 'build_or_config_file',
      'ring-core/project.clj': 'dependencies',
      'amplify/backend.ts': 'deploy_or_infrastructure',
      'db/fixtures/002_groups.rb': 'database_seed',
      'db/seeds/04_admin.rb': 'database_seed',
      'db/seeds.rb': 'database_seed',
    };
    for (const [path, reason] of Object.entries(held)) expect([path, byName(path)]).toEqual([path, reason]);
    // Only folders named exactly so, and seeds only under a database folder.
    for (const path of ['src/builder/index.ts', 'src/rebuild.ts', 'src/configured.ts', 'src/seeds.ts', 'lib/fixtures_helper.rb', 'src/amplifyClient.ts']) {
      expect([path, byName(path)]).toEqual([path, null]);
    }
    expect(changed({ 'db/seeds/04_admin.rb': 'User.create!\n' })).toMatchObject({ mergeable: false, reason: 'database_seed', path: 'db/seeds/04_admin.rb' });
  });

  it('a file held by a word in its path says which word: "its path names configuration", not "a settings or data file"', () => {
    expect(changed({ 'src/components/ConfigPanel.tsx': 'export {}\n' })).toEqual({
      mergeable: false, reason: 'settings_or_data', path: 'src/components/ConfigPanel.tsx', word: 'config',
    });
    const why = (path: string): string => {
      const judgement = changed({ [path]: 'x\n' });
      if (judgement.mergeable) throw new Error(`${path} merged`);
      return reviewedRefusalWhy(judgement);
    };
    expect(why('src/main/java/app/SecurityConfig.java')).toBe('its path names configuration, so it may change the settings the project runs with');
    expect(why('scripts/release-notes.ts')).toBe('its path names a release, so it may change how the project is deployed or run elsewhere, and a revert does not undo a deploy');
    expect(why('src/deployTarget.ts')).toMatch(/^its path names a deployment, /u);
    expect(why('ent/migrate/schema.go')).toBe('its path names a migration, so it may change a database, and a revert does not undo a migration that ran');
    expect(why('tools/ci_shards.py')).toBe('its path names CI, so it may change how CI runs, and CI decides what counts as green');
    // A data file no word held keeps the plain reason.
    expect(why('data/prices.csv')).toBe('it changes a settings or data file');
    expect(changed({ 'data/prices.csv': 'a,b\n' })).not.toHaveProperty('word');
  });

  it('SQL, shell, PowerShell and batch files everywhere, and minified files', () => {
    for (const path of ['sql/V2__add_column.sql', 'conf/evolutions/default/3.sql', 'src/queries/users.sql']) expect([path, byName(path)]).toEqual([path, 'sql_file']);
    for (const path of ['tests/run.sh', 'scripts/tidy.ps1', 'tools/make.bat', 'src/run.cmd', 'bin/x.zsh']) expect([path, byName(path)]).toEqual([path, 'script_file']);
    for (const path of ['static/js/lib.min.js', 'web/vendorish/app.min.css']) expect([path, byName(path)]).toEqual([path, 'minified_file']);
    expect(byName('static/js/lib.js')).toBeNull();
  });

  it('database migrations and schemas', () => {
    for (const path of [
      'db/migrations/001_init.sql', 'priv/repo/migrations/x.exs', 'alembic/versions/a.py', 'prisma/schema.prisma', 'db/schema.rb',
      'src/main/resources/db/changelog/db.changelog-master.yaml', 'db/changelog/001.sql',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'migration']);
    }
    for (const path of ['src/migrate-users.ts', 'conf/evolutions/default/Evolve.scala']) expect([path, byName(path)]).toEqual([path, 'migration']);
    for (const path of ['docs/migrations/v2.md', 'src/changelog/Changelog.tsx']) expect([path, byName(path)]).toEqual([path, null]);
  });

  it('build and test configuration, and test setup', () => {
    for (const path of ['tsconfig.json', 'web/tsconfig.app.json', 'vite.config.ts', 'jest.config.js', 'eslint.config.mjs', 'Makefile', 'turbo.json']) {
      expect([path, byName(path)]).toEqual([path, 'build_or_config_file']);
    }
    expect(byName('test/global-setup.ts')).toBe('test_setup_file');
    expect(byName('docs/setup.md')).toBeNull();
    // Build code in every build language, and where builds keep it.
    for (const path of [
      'app/build.kts', 'cmake/deps.cmake', 'rules.mk', 'tools/defs.bzl', 'pkgs/app.nix', 'gradle/plugins.gradle', 'project/plugins.sbt',
      'buildSrc/src/main/kotlin/Versions.kt', 'meson_options.txt', 'meson.options',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'build_or_config_file']);
    }
    // Settings in code wait as settings (review round 2, M1).
    for (const path of ['config/settings/production.py', 'config/environments/production.rb', 'config/runtime.exs', 'src/config-loader.ts', 'app/secrets/vault.go']) {
      expect([path, byName(path)]).toEqual([path, 'settings_or_data']);
    }
  });

  it('GC\'s own files', () => {
    expect(byName('.gru-command/worktree.toml')).toBe('gru_command_changed');
  });

  it('a binary that is not a picture, and a file Git LFS keeps elsewhere', () => {
    expect(changed({ 'src/blob.ts': BLOB })).toMatchObject({ mergeable: false, reason: 'binary_file', path: 'src/blob.ts' });
    expect(changed({ 'assets/photo.jpg': BLOB })).toMatchObject({ mergeable: true });
    // Git stores a text pointer for an LFS file: Perkins saw the pointer.
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 123456\n`;
    expect(changed({ 'assets/hero.png': pointer, 'src/tiny.ts': 'x\n' })).toMatchObject({ mergeable: false, reason: 'binary_file', path: 'assets/hero.png' });
    expect(changed({ 'src/tiny.ts': 'version 1\n' })).toMatchObject({ mergeable: true });
  });
});

describe('the change itself', () => {
  it('waits when GC cannot tell what it is', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/app.ts': 'export const answer = 44;\n' });
    expect(refusal(judge(repo, base, base))).toBe('no_change');
    expect(refusal(judge(repo, 'f'.repeat(40), head))).toBe('base_unknown');
    expect(refusal(judge(repo, base, 'f'.repeat(40)))).toBe('head_unknown');
    expect(refusal(judge(repo, head, base))).toBe('not_ancestor');
    expect(refusal(judgeReviewedChange({ repoPath: join(repo.path, 'missing'), base, head, target: null, ownerWait: [] }))).toBe('repository_unavailable');
    rmSync(join(repo.path, 'nothing'), { force: true });
  });

  it('a history with several merge bases waits', () => {
    // A criss-cross: each side merged the other, so two commits are both
    // the newest common ancestor, and a change can hide behind either.
    const { repo, base } = fixture();
    repo.git(['checkout', '--quiet', '-b', 'side']);
    commit(repo, { 'src/side.ts': 'export const side = 1;\n' });
    repo.git(['checkout', '--quiet', '-']);
    const main = commit(repo, { 'src/main.ts': 'export const main = 1;\n' });
    repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '-m', 'take side', 'side']);
    const head = repo.git(['rev-parse', 'HEAD']);
    repo.git(['checkout', '--quiet', 'side']);
    repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '-m', 'take main', main]);
    const target = repo.git(['rev-parse', 'HEAD']);
    expect(judgeReviewedChange({ repoPath: repo.path, base: main, head, target, ownerWait: [] })).toMatchObject({ mergeable: false, reason: 'several_merge_bases' });
    expect(judgeReviewedChange({ repoPath: repo.path, base: main, head, target: null, ownerWait: [] })).toMatchObject({ mergeable: false, reason: 'target_unknown' });
    expect(judgeReviewedChange({ repoPath: repo.path, base, head: main, target: null, ownerWait: [] })).toMatchObject({ mergeable: true });
  });

  it('more files than a review covers wait', () => {
    const files: Record<string, string> = {};
    for (let index = 0; index <= 500; index += 1) files[`src/many/f${index}.ts`] = `export const n = ${index};\n`;
    expect(changed(files)).toMatchObject({ mergeable: false, reason: 'delta_too_large' });
  });

  it('waits when git cannot say which files are binary or which are LFS pointers', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/app.ts': 'export const answer = 45;\n' });
    const deadline = carryDeadline(60_000, Date.now);
    const store = carryStore(repo.path, deadline);
    if (typeof store === 'string') throw new Error(store);
    const failing = (fails: (args: readonly string[]) => boolean): CarryRead => (args) => (fails(args) ? { status: 128, stdout: Buffer.alloc(0), overflow: false } : store.read(args));
    const input = { repoPath: repo.path, base, head, target: null, ownerWait: [] };
    expect(judgeReviewedWith(failing((args) => args.includes('--numstat')), input, deadline)).toMatchObject({ mergeable: false, reason: 'binary_unreadable' });
    expect(judgeReviewedWith(failing((args) => args.includes('ls-tree') && args.includes('-l')), input, deadline)).toMatchObject({ mergeable: false, reason: 'binary_unreadable' });
    // The project files beside the changed paths are read the same way.
    expect(judgeReviewedWith(failing((args) => args.includes('--name-only')), input, deadline)).toMatchObject({ mergeable: false, reason: 'project_files_unreadable' });
    expect(judgeReviewedWith(failing((args) => args[0] === 'cat-file'), input, deadline)).toMatchObject({ mergeable: false, reason: 'binary_unreadable' });
    expect(judgeReviewedWith(store.read, input, deadline)).toMatchObject({ mergeable: true });
    // The instruction files' imports are read the same way.
    expect(judgeReviewedWith(failing((args) => args.includes('ls-tree') && args.includes('-r') && !args.includes('-l')), input, deadline))
      .toMatchObject({ mergeable: false, reason: 'instruction_imports_unreadable' });
  });

  it('the first path that waits is the one named', () => {
    expect(changed({ 'src/app.ts': 'x\n', 'Dockerfile': 'FROM scratch\n', 'package.json': '{}\n' })).toMatchObject({ mergeable: false, path: 'Dockerfile' });
  });
});
