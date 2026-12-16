import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  instructionImports,
  judgeReviewedChange,
  reviewedPathRefusal,
  type ReviewedJudgement,
  type ReviewedRefusal,
} from '../src/dispatch/reviewed-change.js';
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
    'src/AGENTS.md': 'Follow @./conventions.md when you change code here.\n\n```\n@./not-an-include.md\n```\n',
    'src/conventions.md': 'Use tabs.\n',
    'src/not-an-include.md': 'Plain notes.\n',
    'test/app.test.ts': "test('answers', () => {});\n",
    'assets/old.bin': BLOB,
  }, 'base');
  return { repo, base };
}

function judge(repo: FixtureRepo, base: string, head: string, ownerWait: readonly string[] = []): ReviewedJudgement {
  return judgeReviewedChange({ repoPath: repo.path, base, head, target: null, rulesAt: base, ownerWait });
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
  return reviewedPathRefusal({ path, oldMode: '100644', newMode: '100644' }, [], new Set());
}

describe('code Perkins read merges', () => {
  it('changed, added, deleted and executable code, tests and pictures', () => {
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
      'assets/old.bin': null,
    });
    const judgement = judge(repo, base, head);
    expect(judgement).toMatchObject({ mergeable: true });
    expect(judgement.mergeable && judgement.files).toEqual(expect.arrayContaining([
      { path: 'src/app.ts', status: 'M' }, { path: 'src/new.ts', status: 'A' }, { path: 'test/app.test.ts', status: 'D' },
      { path: 'assets/logo.png', status: 'A' }, { path: 'assets/old.bin', status: 'D' }, { path: 'scripts-run.ts', status: 'A' },
    ]));
  });
});

describe('what always waits for the owner', () => {
  it('a path the owner listed in [merge.wait]; a path beside it merges', () => {
    expect(changed({ 'payments/charge.ts': 'x\n' }, ['payments/**'])).toMatchObject({ mergeable: false, reason: 'owner_wait_path', path: 'payments/charge.ts' });
    expect(refusal(changed({ 'src/payments.ts': 'x\n' }, ['payments/**']))).toBeNull();
  });

  it('CI configuration, in any CI and as a top-level folder', () => {
    for (const path of ['.github/workflows/ci.yml', '.gitlab-ci.yml', '.circleci/config.yml', 'Jenkinsfile', 'azure-pipelines.yml', 'ci/run.sh']) {
      expect([path, byName(path)]).toEqual([path, 'ci_configuration']);
    }
    expect(byName('src/ci/report.ts')).toBeNull();
  });

  it('agent instructions, their folders, and the files they include', () => {
    for (const path of ['AGENTS.md', 'src/CLAUDE.md', '.cursor/rules/style.md', '.claude/settings.json', '.cursorrules', 'docs/copilot-instructions.md', '.mcp.json']) {
      expect([path, byName(path)]).toEqual([path, 'agent_instructions']);
    }
    // `src/AGENTS.md` includes `@./conventions.md`: an agent working in
    // src/ reads it as an instruction.
    expect(changed({ 'src/conventions.md': 'Use spaces.\n' })).toMatchObject({ mergeable: false, reason: 'agent_instructions', path: 'src/conventions.md' });
    // An include shown as code is no include.
    expect(refusal(changed({ 'src/not-an-include.md': 'More notes.\n' }))).toBeNull();
    expect(instructionImports('See @docs/a.md and `@docs/b.md`, mail me@example.invalid.\n```\n@c.md\n```\n@../up.md', 'x')).toEqual(['x/docs/a.md', 'up.md']);
  });

  it('includes are read from the rules the lane started from, never from the change', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/AGENTS.md': 'Follow @./conventions.md and @./extra.md.\n', 'src/extra.md': 'Be brief.\n' });
    // The new instruction file waits anyway; its new include is not trusted
    // to widen or narrow anything.
    expect(judge(repo, base, head)).toMatchObject({ mergeable: false, reason: 'agent_instructions', path: 'src/AGENTS.md' });
  });

  it('hidden paths, links and submodules, owners and hooks', () => {
    expect(byName('.env.example')).toBe('hidden_path');
    expect(byName('config/.secrets.yml')).toBe('hidden_path');
    expect(reviewedPathRefusal({ path: 'src/link.ts', oldMode: '000000', newMode: '120000' }, [], new Set())).toBe('not_a_plain_file');
    expect(reviewedPathRefusal({ path: 'lib/sub', oldMode: '160000', newMode: '160000' }, [], new Set())).toBe('not_a_plain_file');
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
      'package.json', 'web/package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock',
      'requirements.txt', 'requirements-dev.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Gemfile', 'Gemfile.lock', 'app.gemspec',
      'pom.xml', 'build.gradle', 'build.gradle.kts', 'gleam.toml', 'manifest.toml', 'mix.exs', 'mix.lock', 'composer.json', 'flake.lock',
      'App.csproj', 'Package.swift', 'pubspec.yaml', 'vendor/github.com/x/y.go', 'third_party/lib.c',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'dependencies']);
    }
    // A word inside code or prose is no lock file.
    expect(byName('src/clock.ts')).toBeNull();
    expect(byName('docs/locking.md')).toBeNull();
    expect(byName('docs/requirements.md')).toBeNull();
    expect(refusal(changed({ 'package.json': '{}\n' }))).toBe('dependencies');
  });

  it('what deploys or runs elsewhere, by its usual names', () => {
    for (const path of [
      'Dockerfile', 'docker/Dockerfile.prod', 'api.dockerfile', 'docker-compose.yml', 'docker-compose.override.yml', 'compose.yaml', 'main.tf',
      'env/prod.tfvars', 'infra/app.ts', 'terraform/vpc.tf', 'charts/app/values.yaml', 'helm/values.yaml', 'k8s/service.yaml',
      'Procfile', 'fly.toml', 'vercel.json', 'netlify.toml', 'serverless.yml', 'wrangler.toml', 'scripts/deploy.sh', 'scripts/do-release.ts',
      'bin/publish', 'src/deployTarget.ts', 'tools/release_notes.py',
    ]) {
      expect([path, byName(path)]).toEqual([path, 'deploy_or_infrastructure']);
    }
    // A deploy word inside another word, or in prose, is not one.
    expect(byName('src/pr-media-publisher.ts')).toBeNull();
    expect(byName('docs/release-notes.md')).toBeNull();
    expect(byName('src/released.ts')).toBeNull();
  });

  it('database migrations and schemas', () => {
    for (const path of ['db/migrations/001_init.sql', 'priv/repo/migrations/x.exs', 'alembic/versions/a.py', 'prisma/schema.prisma', 'db/schema.rb']) {
      expect([path, byName(path)]).toEqual([path, 'migration']);
    }
    expect(byName('src/migrate-users.ts')).toBeNull();
  });

  it('build and test configuration, and test setup', () => {
    for (const path of ['tsconfig.json', 'web/tsconfig.app.json', 'vite.config.ts', 'jest.config.js', 'eslint.config.mjs', 'Makefile', 'turbo.json']) {
      expect([path, byName(path)]).toEqual([path, 'build_or_config_file']);
    }
    expect(byName('test/global-setup.ts')).toBe('test_setup_file');
    expect(byName('src/config-loader.ts')).toBeNull();
  });

  it('GC\'s own files', () => {
    expect(byName('.gru-command/worktree.toml')).toBe('gru_command_changed');
  });

  it('a binary that is not a picture', () => {
    expect(changed({ 'assets/data.bin': BLOB })).toMatchObject({ mergeable: false, reason: 'binary_file', path: 'assets/data.bin' });
    expect(changed({ 'assets/photo.jpg': BLOB })).toMatchObject({ mergeable: true });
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
    expect(refusal(judgeReviewedChange({ repoPath: join(repo.path, 'missing'), base, head, target: null, rulesAt: base, ownerWait: [] }))).toBe('repository_unavailable');
    expect(refusal(judgeReviewedChange({ repoPath: repo.path, base, head, target: null, rulesAt: 'f'.repeat(40), ownerWait: [] }))).toBe('instructions_unreadable');
    rmSync(join(repo.path, 'nothing'), { force: true });
  });

  it('the first path that waits is the one named', () => {
    expect(changed({ 'src/app.ts': 'x\n', 'Dockerfile': 'FROM scratch\n', 'package.json': '{}\n' })).toMatchObject({ mergeable: false, path: 'Dockerfile' });
  });
});
