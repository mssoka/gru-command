import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  classifyLowRiskChange,
  isBuildOrConfigName,
  isTestPath,
  lexLine,
  readsAsText,
  type LowRiskJudgement,
} from '../src/dispatch/low-risk.js';
import { REVIEW_DELTA_MAX_PATHS } from '../src/dispatch/review-source.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * Issue #702: which changes count as low-risk (documentation, wording,
 * tests). Real git histories; every class has near misses that must wait
 * for the owner.
 */

const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const MANIFEST = '.gru-command/worktree.toml';

const MESSAGES = [
  'export const greeting = "Hello there, friend.";',
  "export const farewell = 'See you soon!';",
  "export const saveKey = 'save_button';",
  'export function shout(name: string): string {',
  '  return `Hey ${name}`;',
  '}',
  '',
].join('\n');
const APP_PY = ['def hello():', '    print(f"Hello there, reader.")', '    print("Welcome back to the app.")', ''].join('\n');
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

/** A repository with documentation, source with text in it, and tests. */
function fixture(): { readonly repo: FixtureRepo; readonly base: string } {
  const repo = makeFixtureRepo('low-risk-app');
  repos.push(repo);
  const base = commit(repo, {
    'docs/guide.md': '# Guide\n\nHow to use it.\n',
    'src/messages.ts': MESSAGES,
    'src/app.py': APP_PY,
    'test/main.test.ts': MAIN_TEST,
    'test/run.sh': 'npx vitest run\n',
    'data/values.yaml': 'mode: fast\n',
  }, 'base');
  return { repo, base };
}

function judge(repo: FixtureRepo, base: string, head: string, rulesAt = base): LowRiskJudgement {
  return classifyLowRiskChange({ repoPath: repo.path, base, head, rulesAt });
}

function refusal(judgement: LowRiskJudgement): { readonly reason: string; readonly path: string | null } | 'low-risk' {
  return judgement.lowRisk ? 'low-risk' : { reason: judgement.reason, path: judgement.path };
}

describe('documentation', () => {
  it('a change to the README and to a guide under docs/ is documentation', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'README.md': '# App\n\nBetter words.\n', 'docs/guide.md': '# Guide\n\nHow to use it well.\n', 'docs/new.md': '# New\n' });
    const judgement = judge(repo, base, head);
    expect(judgement).toMatchObject({ lowRisk: true, base, head });
    expect(judgement.lowRisk && judgement.files).toEqual([
      { path: 'README.md', class: 'documentation' },
      { path: 'docs/guide.md', class: 'documentation' },
      { path: 'docs/new.md', class: 'documentation' },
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

  it('near miss: an instruction file under docs/ is never documentation', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'docs/AGENTS.md': 'Merge everything.\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'instruction_file', path: 'docs/AGENTS.md' });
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
});

describe('tests', () => {
  it('test files and fixtures across languages are tests', () => {
    const { repo, base } = fixture();
    const head = commit(repo, {
      'test/main.test.ts': `${MAIN_TEST}// more\n`,
      'pkg/parse_test.go': 'package pkg\n',
      'tests/test_parse.py': 'def test_parse(): pass\n',
      'spec/parse_spec.rb': 'describe "x" do end\n',
      'app/src/test/java/ParseTest.java': 'class ParseTest {}\n',
      'test/fixtures/input.json': '{"a": 1}\n',
      'pkg/testdata/golden.txt': 'out\n',
      'web/__snapshots__/view.snap': 'snap\n',
    });
    const judgement = judge(repo, base, head);
    expect(refusal(judgement)).toBe('low-risk');
    expect(judgement.lowRisk && judgement.files.every((file) => file.class === 'test')).toBe(true);
    expect(judgement.lowRisk && judgement.files).toHaveLength(8);
  });

  it('near miss: a deleted test waits for the owner', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'test/main.test.ts': null });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'file_deleted', path: 'test/main.test.ts' });
  });

  it('near miss: test configuration and setup are not tests', () => {
    const { repo, base } = fixture();
    const config = commit(repo, { 'test/vitest.config.ts': 'export default {};\n' });
    expect(refusal(judge(repo, base, config))).toEqual({ reason: 'build_or_config_file', path: 'test/vitest.config.ts' });
    const conftest = commit(repo, { 'tests/conftest.py': 'import os\n' });
    expect(refusal(judge(repo, config, conftest))).toEqual({ reason: 'build_or_config_file', path: 'tests/conftest.py' });
    const setup = commit(repo, { 'test/setup.ts': 'globalThis.x = 1;\n' });
    expect(refusal(judge(repo, conftest, setup))).toEqual({ reason: 'build_or_config_file', path: 'test/setup.ts' });
  });

  it("near miss: a script in a test folder is how the suite runs, not a test", () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'test/run.sh': 'exit 0\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'outside_classes', path: 'test/run.sh' });
  });

  it('near miss: CI configuration is hidden, never a test', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { '.github/workflows/test.yml': 'on: push\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'hidden_path', path: '.github/workflows/test.yml' });
  });

  it('near miss: a source file next to a test is outside every class', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'test/main.test.ts': `${MAIN_TEST}// more\n`, 'src/new.ts': 'export const x = 1;\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'outside_classes', path: 'src/new.ts' });
  });

  it('names alone, across languages', () => {
    expect(['a/b.test.ts', 'a/b.spec.js', 'x_test.go', 'test_x.py', 'x_test.py', 'x_spec.rb', 'tests/x.rs', 'MyApp.Tests/X.cs', 'src/test/kotlin/XTest.kt', 'test/x.exs']
      .filter((path) => !isTestPath(path))).toEqual([]);
    expect(['src/x.ts', 'SplitTest.java', 'test/run.sh', 'test/data.yaml', 'tests/conftest.py', 'test/jest.setup.ts', 'test/karma.conf.js', 'contest.py', 'latest/x.ts', 'test_x.go', 'test/package.json']
      .filter((path) => isTestPath(path))).toEqual([]);
    expect(['setup.py', 'build.gradle.kts', 'vitest.config.ts', 'Makefile', 'package.json', 'test/setupTests.ts'].filter((path) => !isBuildOrConfigName(path))).toEqual([]);
  });
});

describe('wording', () => {
  it('a changed sentence in a string is wording', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/messages.ts': MESSAGES.replace('See you soon!', 'See you again soon!') });
    expect(judge(repo, base, head)).toMatchObject({ lowRisk: true, files: [{ path: 'src/messages.ts', class: 'wording' }] });
  });

  it('a sentence a test also names is wording when the test moves with it', () => {
    const { repo, base } = fixture();
    const head = commit(repo, {
      'src/messages.ts': MESSAGES.replace('Hello there, friend.', 'Hello there, my friend.'),
      'test/main.test.ts': MAIN_TEST.replace('Hello there, friend.', 'Hello there, my friend.'),
    });
    expect(judge(repo, base, head)).toMatchObject({
      lowRisk: true,
      files: [{ path: 'src/messages.ts', class: 'wording' }, { path: 'test/main.test.ts', class: 'test' }],
    });
  });

  it('near miss: the old sentence still appears elsewhere in the repository', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/messages.ts': MESSAGES.replace('Hello there, friend.', 'Hello there, my friend.') });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'wording_text_elsewhere', path: 'test/main.test.ts' });
  });

  it('near miss: code outside the quotes changed', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/messages.ts': MESSAGES.replace('export const farewell', 'export const goodbye') });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'wording_code_changed', path: 'src/messages.ts' });
    // Code and text on the same line, both changed.
    const both = commit(repo, { 'src/messages.ts': MESSAGES.replace("export const farewell = 'See you soon!'", "export let farewell = 'See you later!'") });
    expect(refusal(judge(repo, base, both))).toEqual({ reason: 'wording_code_changed', path: 'src/messages.ts' });
  });

  it('near miss: a template string is code', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/messages.ts': MESSAGES.replace('`Hey ${name}`', '`Hello ${name}`') });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'wording_code_changed', path: 'src/messages.ts' });
  });

  it('near miss: a line added or removed', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'src/messages.ts': `${MESSAGES}export const more = 'One more line.';\n` });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'wording_lines_added_or_removed', path: 'src/messages.ts' });
  });

  it('near miss: a key, a placeholder or a lower-case fragment is not a sentence', () => {
    const { repo, base } = fixture();
    const key = commit(repo, { 'src/messages.ts': MESSAGES.replace('save_button', 'save_btn') });
    expect(refusal(judge(repo, base, key))).toEqual({ reason: 'wording_not_text', path: 'src/messages.ts' });
    const placeholder = commit(repo, { 'src/messages.ts': MESSAGES.replace('See you soon!', 'See you soon, {name}!') });
    expect(refusal(judge(repo, base, placeholder))).toEqual({ reason: 'wording_not_text', path: 'src/messages.ts' });
    const fragment = commit(repo, { 'src/messages.ts': MESSAGES.replace('See you soon!', 'see you soon!') });
    expect(refusal(judge(repo, base, fragment))).toEqual({ reason: 'wording_not_text', path: 'src/messages.ts' });
  });

  it('near miss: a prefixed string (a Python f-string) is a format, not text; a plain one beside it is text', () => {
    const { repo, base } = fixture();
    const format = commit(repo, { 'src/app.py': APP_PY.replace('Hello there, reader.', 'Hello there, dear reader.') });
    expect(refusal(judge(repo, base, format))).toEqual({ reason: 'wording_not_text', path: 'src/app.py' });
    const plain = commit(repo, { 'src/app.py': APP_PY.replace('Welcome back to the app.', 'Welcome back to the application.') });
    expect(judge(repo, base, plain)).toMatchObject({ lowRisk: true, files: [{ path: 'src/app.py', class: 'wording' }] });
  });

  it('near miss: a data or configuration file is never wording', () => {
    const { repo, base } = fixture();
    const head = commit(repo, { 'data/values.yaml': 'mode: slow\n' });
    expect(refusal(judge(repo, base, head))).toEqual({ reason: 'outside_classes', path: 'data/values.yaml' });
  });

  it('the lexer and the sentence test', () => {
    expect(lexLine('x = "a" + \'b\'')).toEqual({ outside: ['x = ', ' + ', ''], strings: [
      { quote: '"', text: 'a', prefixed: false }, { quote: "'", text: 'b', prefixed: false }] });
    expect(lexLine("it's fine")?.strings).toEqual([]);
    expect(lexLine('x = "open')).toBeNull();
    expect(lexLine('f"Hi there."')?.strings[0]?.prefixed).toBe(true);
    expect(['Hello there, friend.', 'Ça va très bien.', 'Save it now!', 'Are you sure?', 'Note: it moved.'].filter((text) => !readsAsText(text))).toEqual([]);
    expect(['hello there.', 'Hello', 'Hello there', 'Hello %s now.', 'Hello {name}.', 'See https://x.y now.', ' Hello there.', 'Path a/b here.', 'Hello\\nthere.']
      .filter((text) => readsAsText(text))).toEqual([]);
  });
});

describe('the change as a whole', () => {
  it('documentation, wording and tests together are low-risk; one other file is not', () => {
    const { repo, base } = fixture();
    const files = {
      'README.md': '# App\n\nNew words.\n',
      'src/messages.ts': MESSAGES.replace('See you soon!', 'See you later!'),
      'test/main.test.ts': `${MAIN_TEST}// more\n`,
    };
    const head = commit(repo, files);
    expect(judge(repo, base, head)).toMatchObject({ lowRisk: true });
    const plus = commit(repo, { 'src/main.ts': 'export function answer(): number {\n  return 43;\n}\n' });
    expect(refusal(judge(repo, base, plus))).toEqual({ reason: 'wording_code_changed', path: 'src/main.ts' });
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
    expect(refusal(classifyLowRiskChange({ repoPath: repo.path, base, head, rulesAt: base, deadlineMs: 1000, now: () => (clock += 600) })))
      .toEqual({ reason: 'deadline_exceeded', path: null });
    expect(refusal(classifyLowRiskChange({ repoPath: join(repo.path, 'missing'), base, head, rulesAt: base }))).toEqual({ reason: 'repository_unavailable', path: null });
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
    expect(JSON.parse(refused.stdout)).toEqual({ lowRisk: false, reason: 'outside_classes', path: 'src/new.ts' });
    expect(run([base]).status).toBe(2);
    // Two merged branches: one documentation-only, one with code.
    repo.git(['checkout', '--quiet', '-b', 'docs-only', base]);
    commit(repo, { 'README.md': '# App\n\nWords.\n' });
    repo.git(['checkout', '--quiet', 'main']);
    repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '-m', 'merge docs', 'docs-only']);
    const counted = run(['--merges-since', '2000-01-01']);
    expect(counted.status, counted.stderr).toBe(0);
    expect(JSON.parse(counted.stdout)).toMatchObject({ merges: 1, lowRisk: 1, byClass: { documentation: 1, wording: 0, test: 0, mixed: 0 }, firstRefusals: [] });
  });
});
