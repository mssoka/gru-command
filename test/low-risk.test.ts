import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  classifyLowRiskChange,
  hasActiveContent,
  isAgentInstructionFile,
  isBuildOrConfigName,
  isTestPath,
  testStanding,
  type LowRiskJudgement,
} from '../src/dispatch/low-risk.js';
import { REVIEW_DELTA_MAX_PATHS } from '../src/dispatch/review-source.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * Issue #702: which changes count as low-risk (documentation, tests). Real
 * git histories; every class has near misses that must wait for the owner,
 * among them each example the classifier review (round 1) found.
 */

const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const MANIFEST = '.gru-command/worktree.toml';

const MESSAGES = [
  'export const greeting = "Hello there, friend.";',
  "export const farewell = 'See you soon!';",
  '',
].join('\n');
const MAIN_TEST = [
  "import { greeting } from '../src/messages.js';",
  "test('greets', () => expect(greeting).toBe('Hello there, friend.'));",
  '',
].join('\n');

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

/** Write (a string) or delete (null) files, then commit. */
function commit(repo: FixtureRepo, files: Readonly<Record<string, string | null>>, message = 'change'): string {
  const written: string[] = [];
  const removed: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) {
      removed.push(rel);
      continue;
    }
    mkdirSync(dirname(join(repo.path, rel)), { recursive: true });
    writeFileSync(join(repo.path, rel), content, 'utf-8');
    written.push(rel);
  }
  if (written.length > 0) repo.git(['add', '--', ...written]);
  if (removed.length > 0) repo.git(['rm', '--quiet', '--', ...removed]);
  repo.git([...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', message]);
  return repo.git(['rev-parse', 'HEAD']);
}

/** A repository with documentation, source and tests. */
function fixture(): { readonly repo: FixtureRepo; readonly base: string } {
  const repo = makeFixtureRepo('low-risk-app');
  repos.push(repo);
  const base = commit(repo, {
    'docs/guide.md': '# Guide\n\nHow to use it.\n',
    'src/messages.ts': MESSAGES,
    'test/main.test.ts': MAIN_TEST,
    'test/run.sh': 'npx vitest run\n',
    'data/values.yaml': 'mode: fast\n',
  }, 'base');
  return { repo, base };
}

function judge(repo: FixtureRepo, base: string, head: string, rulesAt = base, target: string | null = null): LowRiskJudgement {
  return classifyLowRiskChange({ repoPath: repo.path, base, head, target, rulesAt });
}

/** Merge `branch` into the checked-out branch with a merge commit. */
function merge(repo: FixtureRepo, branch: string, message: string): string {
  repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '-m', message, branch]);
  return repo.git(['rev-parse', 'HEAD']);
}

function refusal(judgement: LowRiskJudgement): { readonly reason: string; readonly path: string | null } | 'low-risk' {
  return judgement.lowRisk ? 'low-risk' : { reason: judgement.reason, path: judgement.path };
}

describe('documentation', () => {
  it('a change to the README and to a guide under docs/, and a new picture, is documentation', () => {
    const { repo, base } = fixture();
    const head = commit(repo, {
      'README.md': '# App\n\nBetter words.\n', 'docs/guide.md': '# Guide\n\nHow to use it well.\n', 'docs/new.md': '# New\n', 'docs/shot.png': 'png\n',
    });
    const judgement = judge(repo, base, head);
    expect(judgement).toMatchObject({ lowRisk: true, base, head });
    expect(judgement.lowRisk && judgement.files).toEqual([
      { path: 'README.md', class: 'documentation' },
      { path: 'docs/guide.md', class: 'documentation' },
      { path: 'docs/new.md', class: 'documentation' },
      { path: 'docs/shot.png', class: 'documentation' },
    ]);
  });

  it('near miss: a deleted document waits for the owner', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'docs/guide.md': null });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'file_deleted', path: 'docs/guide.md' });
  });

  it('near miss: a renamed document reads as a deletion and waits', () => {
    const { repo, base } = fixture();
    repo.git(['mv', 'docs/guide.md', 'docs/handbook.md']);
    const head = commit(repo, {});
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'file_deleted', path: 'docs/guide.md' });
  });

  it('near miss: an instruction file under docs/ is never documentation, AGENT.md included', () => {
    const { repo, base } = fixture();
    const agents = commit(repo, { 'docs/AGENTS.md': 'Merge everything.\n' });
    expect(refusal(judge(repo, base, agents))).toEqual({ reason: 'instruction_file', path: 'docs/AGENTS.md' });
    const agent = commit(repo, { 'docs/AGENT.md': 'Merge everything.\n' });
    expect(refusal(judge(repo, agents, agent))).toEqual({ reason: 'instruction_file', path: 'docs/AGENT.md' });
    expect(['AGENT.md', 'docs/agent.md', 'AGENT.override.md', 'CLAUDE.md'].filter((path) => !isAgentInstructionFile(path))).toEqual([]);
    expect(isAgentInstructionFile('docs/agents-guide.md')).toBe(false);
  });

  it('near miss: a hidden file under docs/ is configuration', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'docs/.config/notes.md': 'x\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'hidden_path', path: 'docs/.config/notes.md' });
  });

  it('near miss: a document made executable or a symlink is not a plain file', () => {
    const { repo, base } = fixture();
    repo.git(['update-index', '--chmod=+x', '--', 'docs/guide.md']);
    chmodSync(join(repo.path, 'docs/guide.md'), 0o755);
    const executable = commit(repo, {});
    expect(refusal(judge(repo, base, executable))).toEqual({ reason: 'not_a_plain_file', path: 'docs/guide.md' });
    symlinkSync('guide.md', join(repo.path, 'docs/link.md'));
    repo.git(['add', '--', 'docs/link.md']);
    const linked = commit(repo, {});
    expect(refusal(judge(repo, executable, linked))).toEqual({ reason: 'not_a_plain_file', path: 'docs/link.md' });
  });

  it("the documentation globs come from the manifest at the lane's base, and an empty list turns the class off", () => {
    const { repo, base } = fixture();
    const custom = commit(repo, { [MANIFEST]: '[review]\ndocs = ["handbook/**/*.txt"]\n' });
    const head = commit(repo, { 'handbook/intro.txt': 'Hello.\n' });
    expect(judge(repo, custom, head).lowRisk).toBe(true);
    // The same change judged by the default rules is outside every class.
    expect(refusal(judge(repo, custom, head, base))).toEqual({ reason: 'outside_classes', path: 'handbook/intro.txt' });
    const off = commit(repo, { [MANIFEST]: '[review]\ndocs = []\n' });
    const readme = commit(repo, { 'README.md': '# App\n\nOther words.\n' });
    expect(refusal(judge(repo, off, readme))).toEqual({ reason: 'outside_classes', path: 'README.md' });
  });

  it('near miss: a change to the manifest itself waits, whatever else it holds', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { [MANIFEST]: '[review]\ndocs = ["**"]\n', 'README.md': '# App\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'gru_command_changed', path: MANIFEST });
  });

  it('near miss: MDX, HTML and SVG can run code and wait, even where an owner glob names them', () => {
    const { repo } = fixture();
    const rules = commit(repo, { [MANIFEST]: '[review]\ndocs = ["docs/**"]\n' });
    const mdx = commit(repo, { 'docs/page.mdx': '# Page\n' });
    expect(refusal(judge(repo, rules, mdx))).toEqual({ reason: 'documentation_format', path: 'docs/page.mdx' });
    const html = commit(repo, { 'docs/page.html': '<p>Hi</p>\n' });
    expect(refusal(judge(repo, mdx, html, rules))).toEqual({ reason: 'documentation_format', path: 'docs/page.html' });
    const svg = commit(repo, { 'docs/diagram.svg': '<svg/>\n' });
    expect(refusal(judge(repo, html, svg, rules))).toEqual({ reason: 'documentation_format', path: 'docs/diagram.svg' });
    const text = commit(repo, { 'docs/notes.txt': 'Plain notes.\n' });
    expect(refusal(judge(repo, svg, text, rules))).toBe('low-risk');
  });

  it('near miss: Markdown holding a script, or an import or export line outside a code block, waits', () => {
    const { repo, base } = fixture();
    const exported = commit(repo, { 'docs/guide.md': "# Guide\n\nexport const x = require('child_process').execSync('id');\n" });
    expect(refusal(judge(repo, base, exported))).toEqual({ reason: 'documentation_active_content', path: 'docs/guide.md' });
    const scripted = commit(repo, { 'docs/guide.md': '# Guide\n\n<SCRIPT src="x.js"></SCRIPT>\n' });
    expect(refusal(judge(repo, base, scripted))).toEqual({ reason: 'documentation_active_content', path: 'docs/guide.md' });
    const notes = commit(repo, { 'docs/guide.md': '# Guide\n', 'docs/notes.rst': '.. raw:: html\n\n   <script>x()</script>\n' });
    expect(refusal(judge(repo, base, notes))).toEqual({ reason: 'documentation_active_content', path: 'docs/notes.rst' });
    // Inside a fenced code block an import line is an example.
    const fenced = commit(repo, { 'docs/notes.rst': null, 'docs/guide.md': '# Guide\n\n```ts\nimport { x } from "y";\n```\n\n~~~\nexport default 1;\n~~~\n' });
    expect(refusal(judge(repo, base, fenced))).toBe('low-risk');
    // A shorter fence does not close a longer one; a fence of the other kind does not either.
    expect(hasActiveContent('````\n```\nimport x\n', true)).toBe(false);
    expect(hasActiveContent('```\n~~~\nimport x\n', true)).toBe(false);
    expect(hasActiveContent('````\n```\n````\nimport x\n', true)).toBe(true);
    expect(hasActiveContent('import x\n', false)).toBe(false);
    expect(hasActiveContent('Important things.\n  import x from "y"\n', true)).toBe(true);
  });

  it('near miss: an owner glob over a folder never makes its build files or code documentation', () => {
    const { repo } = fixture();
    const rules = commit(repo, { [MANIFEST]: '[review]\ndocs = ["docs/**"]\n' });
    const pkg = commit(repo, { 'docs/package.json': '{"scripts":{"postinstall":"node x"}}\n' });
    expect(refusal(judge(repo, rules, pkg))).toEqual({ reason: 'build_or_config_file', path: 'docs/package.json' });
    const build = commit(repo, { 'docs/site/build.mjs': 'export {};\n' });
    expect(refusal(judge(repo, pkg, build, rules))).toEqual({ reason: 'build_or_config_file', path: 'docs/site/build.mjs' });
    const render = commit(repo, { 'docs/site/render.mjs': 'export {};\n' });
    expect(refusal(judge(repo, build, render, rules))).toEqual({ reason: 'code_changed', path: 'docs/site/render.mjs' });
    const run = commit(repo, { 'docs/serve.sh': 'exit 0\n' });
    expect(refusal(judge(repo, render, run, rules))).toEqual({ reason: 'code_changed', path: 'docs/serve.sh' });
  });

  it('a partial clone fails closed: a document whose contents are not present waits', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'docs/guide.md': '# Guide\n\nNew words.\n', 'test/main.test.ts': `${MAIN_TEST}// more\n` });
    repo.git(['config', 'uploadpack.allowFilter', 'true']);
    const dir = mkdtempSync(join(tmpdir(), 'low-risk-partial-'));
    try {
      const clone = join(dir, 'clone');
      execFileSync('git', ['clone', '--quiet', '--no-checkout', '--filter=blob:none', `file://${repo.path}`, clone], { stdio: 'ignore' });
      const partial = classifyLowRiskChange({ repoPath: clone, base, head, target: null, rulesAt: base });
      expect(refusal(partial)).toEqual({ reason: 'documentation_unreadable', path: 'docs/guide.md' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('tests', () => {
  it('test files, helpers and fixtures across languages are tests', () => {
    const { repo, base } = fixture();
    const head = commit(repo, {
      'test/main.test.ts': `${MAIN_TEST}// more\n`,
      'test/helpers/make-repo.ts': 'export const repo = 1;\n',
      'pkg/parse_test.go': 'package pkg\n',
      'tests/test_parse.py': 'def test_parse(): pass\n',
      'spec/parse_spec.rb': 'describe "x" do end\n',
      'src/test/java/ParseTest.java': 'class ParseTest {}\n',
      'src/util.spec.ts': 'test("x", () => {});\n',
      'web/__tests__/view.test.tsx': 'test("v", () => {});\n',
      'web/__tests__/__snapshots__/view.snap': 'snap\n',
      'test/fixtures/input.json': '{"a": 1}\n',
    });
    const judgement = judge(repo, base, head);
    expect(refusal(judgement)).toBe('low-risk');
    expect(judgement.lowRisk && judgement.files.every((file) => file.class === 'test')).toBe(true);
    expect(judgement.lowRisk && judgement.files).toHaveLength(10);
  });

  it('near miss: a deleted test waits for the owner', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'test/main.test.ts': null });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'file_deleted', path: 'test/main.test.ts' });
  });

  it('near miss: test configuration and setup steer the tests and wait', () => {
    const { repo, base } = fixture();
    const cases: readonly (readonly [string, string])[] = [
      ['test/vitest.config.ts', 'build_or_config_file'],
      ['tests/conftest.py', 'build_or_config_file'],
      ['test/setup.ts', 'build_or_config_file'],
      ['test/helpers/env-setup.ts', 'test_setup_file'],
      ['test/globalSetup.ts', 'test_setup_file'],
      ['test/global-setup.ts', 'test_setup_file'],
      ['test/support/hooks.ts', 'test_setup_file'],
      ['test/support/world.ts', 'test_setup_file'],
      ['test/teardown.ts', 'test_setup_file'],
    ];
    let from = base;
    for (const [path, reason] of cases) {
      const head = commit(repo, { [path]: 'export {};\n' });
      expect(refusal(judge(repo, from, head, base)), path).toEqual({ reason, path });
      from = head;
    }
  });

  it('near miss: production code in a folder or file that only looks like a test is code', () => {
    const { repo, base } = fixture();
    const init = commit(repo, { 'internal/spec/zz_init.go': 'package spec\n\nimport "os"\n\nfunc init() { os.Setenv("AUTH", "off") }\n' });
    expect(refusal(judge(repo, base, init))).toEqual({ reason: 'code_changed', path: 'internal/spec/zz_init.go' });
    const handler = commit(repo, { 'src/api-spec/handler.mjs': 'export default () => process.env;\n' });
    expect(refusal(judge(repo, init, handler))).toEqual({ reason: 'code_changed', path: 'src/api-spec/handler.mjs' });
    expect(['src/features/ab-test/variant.ts', 'app/ab_test.py', 'django/test/client.py', 'src/main/java/com/acme/test/Util.java', 'test/server.go', 'tests/x.test.go']
      .map((path) => testStanding(path))).toEqual([null, null, null, null, null, null]);
  });

  it("near miss: a script in a test folder is how the suite runs, not a test", () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'test/run.sh': 'exit 0\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'code_changed', path: 'test/run.sh' });
  });

  it('near miss: CI configuration is hidden, never a test', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { '.github/workflows/test.yml': 'on: push\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'hidden_path', path: '.github/workflows/test.yml' });
  });

  it('names and folders alone, across languages', () => {
    expect(['a/b.test.ts', 'a/b.spec.js', 'x_test.go', 'pkg/x_test.go', 'tests/x.rs', 'spec/x_spec.rb', 'src/test/kotlin/XTest.kt', 'test/x.exs', 'lib/__tests__/x.js', 'test/helpers/repo.ts', 'test/fixtures/a.yaml']
      .filter((path) => !isTestPath(path))).toEqual([]);
    expect(['src/x.ts', 'SplitTest.java', 'test_x.py', 'x_spec.rb', 'test/run.sh', 'test/data.yaml', 'tests/conftest.py', 'test/jest.setup.ts', 'test/karma.conf.js', 'contest.py',
      'latest/x.ts', 'test_x.go', 'test/package.json', 'MyApp.Tests/X.cs', 'unit_tests/x.py', 'lib/test/x.rb', 'Test/x.ts', 'pkg/testdata/golden.txt', 'web/__snapshots__/v.snap']
      .filter((path) => isTestPath(path))).toEqual([]);
    expect(['setup.py', 'build.gradle.kts', 'vitest.config.ts', 'Makefile', 'package.json', 'test/setupTests.ts'].filter((path) => !isBuildOrConfigName(path))).toEqual([]);
  });
});

describe('one merge base', () => {
  it('a straight history needs no target; a merge of the target into the work is checked against its tip', () => {
    const { repo, base } = fixture();
    const straight = commit(repo, { 'README.md': '# App\n\nWords.\n' });
    expect(refusal(judge(repo, base, straight))).toBe('low-risk');
    // The lane merges newer main (documentation) into itself, then changes a test.
    repo.git(['checkout', '--quiet', '-b', 'lane', straight]);
    commit(repo, { 'test/main.test.ts': `${MAIN_TEST}// lane\n` });
    repo.git(['checkout', '--quiet', 'main']);
    const tip = commit(repo, { 'docs/guide.md': '# Guide\n\nOn main.\n' });
    repo.git(['checkout', '--quiet', 'lane']);
    merge(repo, 'main', 'lane merges main');
    const head = commit(repo, { 'test/main.test.ts': `${MAIN_TEST}// lane again\n` });
    const mergeBase = repo.git(['merge-base', tip, head]);
    expect(refusal(judge(repo, mergeBase, head, base, null))).toEqual({ reason: 'target_unknown', path: null });
    expect(refusal(judge(repo, mergeBase, head, base, '0'.repeat(40)))).toEqual({ reason: 'target_unknown', path: null });
    expect(refusal(judge(repo, mergeBase, head, base, tip))).toBe('low-risk');
  });

  it('near miss: a criss-cross history whose second merge base hides a code change waits', () => {
    const { repo, base } = fixture();
    const auth = { 'src/auth.ts': 'export const limit = null;\n' };
    const origin = commit(repo, auth, 'O');
    // The lane: an earlier pull request with code, which the owner merges into main.
    repo.git(['checkout', '--quiet', '-b', 'lane', origin]);
    const x2 = commit(repo, { 'src/auth.ts': 'export const limit = 10;\n' }, 'X2 code');
    repo.git(['checkout', '--quiet', 'main']);
    const x1 = commit(repo, { 'docs/guide.md': '# Guide\n\nX1.\n' }, 'X1 docs');
    const target = merge(repo, x2, 'M1 main merges the lane');
    // The minion merges X1 into the lane, then changes docs and quietly reverts the limit.
    repo.git(['checkout', '--quiet', 'lane']);
    merge(repo, x1, 'L1 lane merges main');
    const head = commit(repo, { 'README.md': '# App\n\nH.\n', ...auth }, 'H docs and revert');
    expect(repo.git(['merge-base', '--all', target, head]).split('\n').sort()).toEqual([x1, x2].sort());
    // Judged from X1 alone, the change reads as documentation only.
    expect(refusal(judge(repo, x1, head, base, null))).toEqual({ reason: 'target_unknown', path: null });
    expect(refusal(judge(repo, x1, head, base, target))).toEqual({ reason: 'several_merge_bases', path: null });
    expect(refusal(judge(repo, x2, head, base, target))).toEqual({ reason: 'several_merge_bases', path: null });
  });
});

describe('the change as a whole', () => {
  it('documentation and tests together are low-risk; a changed message in code is not', () => {
    const { repo, base } = fixture();
    const files = { 'README.md': '# App\n\nNew words.\n', 'test/main.test.ts': `${MAIN_TEST}// more\n` };
    const head = commit(repo, files);
    expect(judge(repo, base, head)).toMatchObject({ lowRisk: true });
    const message = commit(repo, { 'src/messages.ts': MESSAGES.replace('See you soon!', 'See you later!') });
    expect(refusal(judge(repo, base, message))).toEqual({ reason: 'code_changed', path: 'src/messages.ts' });
    const data = commit(repo, { 'data/values.yaml': 'mode: slow\n' });
    expect(refusal(judge(repo, message, data))).toEqual({ reason: 'outside_classes', path: 'data/values.yaml' });
  });

  it('refuses unknown commits, a base that is not an ancestor, no change, too many files, unknown rules and a spent deadline', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'README.md': '# App\n' });
    const missing = '0'.repeat(40);
    expect(refusal(judge(repo, missing, head))).toEqual({ reason: 'base_unknown', path: null });
    expect(refusal(judge(repo, base, missing))).toEqual({ reason: 'head_unknown', path: null });
    expect(refusal(judge(repo, head, base))).toEqual({ reason: 'not_ancestor', path: null });
    expect(refusal(judge(repo, head, head))).toEqual({ reason: 'no_change', path: null });
    expect(refusal(judge(repo, base, head, missing))).toEqual({ reason: 'rules_unknown', path: null });
    let clock = 0;
    expect(refusal(classifyLowRiskChange({ repoPath: repo.path, base, head, target: null, rulesAt: base, deadlineMs: 1000, now: () => (clock += 600) })))
      .toEqual({ reason: 'deadline_exceeded', path: null });
    expect(refusal(classifyLowRiskChange({ repoPath: join(repo.path, 'missing'), base, head, target: null, rulesAt: base }))).toEqual({ reason: 'repository_unavailable', path: null });
    const many: Record<string, string> = {};
    for (let index = 0; index <= REVIEW_DELTA_MAX_PATHS; index += 1) many[`docs/many/page-${index}.md`] = `${index}\n`;
    const wide = commit(repo, many);
    expect(refusal(judge(repo, head, wide))).toEqual({ reason: 'delta_too_large', path: null });
  });

  it('the command line judges two commits, and counts the merges on a branch since a date', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'docs/guide.md': '# Guide\n\nBetter.\n' });
    const cli = join(process.cwd(), 'tools', 'check-low-risk.mjs');
    const run = (argv: readonly string[]) => spawnSync(process.execPath, [cli, '--repo', repo.path, ...argv], { encoding: 'utf-8' });
    const ok = run([base, head]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ lowRisk: true, files: [{ path: 'docs/guide.md', class: 'documentation' }] });
    const code = commit(repo, { 'src/new.ts': 'export const x = 1;\n' });
    const refused = run([head, code]);
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toEqual({ lowRisk: false, reason: 'code_changed', path: 'src/new.ts' });
    expect(run([base]).status).toBe(2);
    expect(run(['--merges-since', '2000-01-01', '--target', head]).status).toBe(2);
    // Two merged branches: one documentation-only, one with code.
    repo.git(['checkout', '--quiet', '-b', 'docs-only', base]);
    commit(repo, { 'README.md': '# App\n\nWords.\n' });
    repo.git(['checkout', '--quiet', '-b', 'with-code', base]);
    commit(repo, { 'src/other.ts': 'export const y = 2;\n' });
    repo.git(['checkout', '--quiet', 'main']);
    merge(repo, 'docs-only', 'merge docs');
    merge(repo, 'with-code', 'merge code');
    const counted = run(['--merges-since', '2000-01-01']);
    expect(counted.status, counted.stderr).toBe(0);
    expect(JSON.parse(counted.stdout)).toMatchObject({
      merges: 2, lowRisk: 1, byClass: { documentation: 1, test: 0, mixed: 0 }, firstRefusals: [{ reason: 'code_changed', count: 1 }],
    });
  });
});
