#!/usr/bin/env node
/**
 * Lint the [verify] scopes of a worktree manifest (issue #635).
 *
 * The checks live in src/verify/scope-lint.ts (see its header for the exact
 * rules): posix-grep-class, report-path-cleared, producer-exit-asserted,
 * dist-needs-build and heavy-config. This CLI reads a manifest, the
 * repository's npm scripts and the test files its scopes name, and prints
 * one line per finding: `<scope>: [<check>] <detail>`.
 *
 * usage: node tools/lint-verify-scopes.mjs [--root <dir>] [--manifest <path>]
 *          [--scope <name>]... [--heavy <test path>]... [--heavy-list <file>]
 *   --root        repository root (default: the current directory)
 *   --manifest    manifest path (default: <root>/.gru-command/worktree.toml)
 *   --scope       lint only this scope (repeatable; default: every scope)
 *   --heavy       a heavy-phase test file, repo-relative (repeatable)
 *   --heavy-list  a file listing heavy-phase test files, one per line
 *   Without --heavy/--heavy-list the heavy-config check is skipped.
 *
 * The rules follow GC's own npm/vitest conventions (`dist/`, `npm run build`,
 * the vitest heavy config); on another toolchain only the grep, report-path
 * and producer-exit checks have anything to find. This CLI does NOT know the
 * grandfather list in test/test-budgets.test.ts: on this repository it
 * reports the grandfathered scopes too — lint the scopes you add with
 * --scope.
 *
 * Exit 0 = every linted scope is clean; 1 = findings; 2 = usage error or an
 * unreadable manifest. Needs the build (it runs dist/verify/scope-lint.js).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOL = 'lint-verify-scopes';
const here = dirname(fileURLToPath(import.meta.url));

function fail(message, code) {
  process.stderr.write(`${TOOL}: ${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
let root = process.cwd();
let manifestPath = null;
const scopes = [];
const heavy = [];
let heavyGiven = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '-h' || arg === '--help') {
    process.stdout.write(
      'usage: node tools/lint-verify-scopes.mjs [--root <dir>] [--manifest <path>] [--scope <name>]... [--heavy <path>]... [--heavy-list <file>]\n' +
        '  Lints verify scopes: posix-grep-class, report-path-cleared, producer-exit-asserted, dist-needs-build, heavy-config.\n' +
        '  For npm/vitest repositories (GC\'s own conventions). It does not know the grandfather list in\n' +
        '  test/test-budgets.test.ts, so on this repository it also reports the grandfathered scopes: use --scope.\n',
    );
    process.exit(0);
  }
  const takesValue = ['--root', '--manifest', '--scope', '--heavy', '--heavy-list'];
  if (!takesValue.includes(arg)) fail(arg.startsWith('-') ? `unknown option: ${arg}` : `unexpected argument: ${arg}`, 2);
  const value = args[index + 1];
  if (value === undefined || value === '') fail(`${arg} requires a value`, 2);
  index += 1;
  if (arg === '--root') root = resolve(value);
  else if (arg === '--manifest') manifestPath = resolve(value);
  else if (arg === '--scope') scopes.push(value);
  else if (arg === '--heavy') { heavy.push(value); heavyGiven = true; }
  else {
    let text;
    try {
      text = readFileSync(resolve(value), 'utf-8');
    } catch (error) {
      fail(`cannot read --heavy-list ${value}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    heavy.push(...text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#')));
    heavyGiven = true;
  }
}
manifestPath ??= join(root, '.gru-command', 'worktree.toml');

async function load(relative) {
  const path = join(here, '..', 'dist', relative);
  if (!existsSync(path)) fail(`${join('dist', relative)} is missing — run npm run build first`, 2);
  return import(pathToFileURL(path).href);
}
const { lintVerifyScope, scopeTestFiles, sourceSpawnsBuild } = await load(join('verify', 'scope-lint.js'));
const { parseWorktreeManifest } = await load(join('worktrees', 'manifest.js'));

let manifest;
try {
  manifest = parseWorktreeManifest(readFileSync(manifestPath, 'utf-8'), manifestPath);
} catch (error) {
  fail(`cannot read the manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`, 2);
}
const declared = Object.keys(manifest.verify);
for (const scope of scopes) {
  if (!declared.includes(scope)) fail(`scope "${scope}" is not declared in ${manifestPath} (${declared.length} scopes are)`, 2);
}

let packageScripts = null;
const packageFile = join(root, 'package.json');
if (existsSync(packageFile)) {
  try {
    const parsed = JSON.parse(readFileSync(packageFile, 'utf-8'));
    if (parsed !== null && typeof parsed.scripts === 'object' && parsed.scripts !== null) packageScripts = parsed.scripts;
  } catch (error) {
    fail(`cannot read ${packageFile}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

const linted = scopes.length > 0 ? scopes : declared;
const consumers = new Set();
for (const scope of linted) {
  for (const file of scopeTestFiles(manifest.verify[scope])) {
    const path = isAbsolute(file) ? file : join(root, file);
    if (!existsSync(path)) continue;
    if (sourceSpawnsBuild(readFileSync(path, 'utf-8'))) consumers.add(file);
  }
}

let findings = 0;
let dirty = 0;
for (const scope of linted) {
  const found = lintVerifyScope(scope, manifest.verify[scope], {
    heavyPaths: heavyGiven ? heavy : null,
    packageScripts,
    buildConsumers: [...consumers],
  });
  if (found.length > 0) dirty += 1;
  for (const finding of found) {
    findings += 1;
    process.stdout.write(`${scope}: [${finding.check}] ${finding.detail}\n`);
  }
}
if (!heavyGiven) process.stderr.write(`${TOOL}: heavy-config not checked (no --heavy or --heavy-list given)\n`);
if (findings > 0) fail(`${findings} finding(s) in ${dirty} of ${linted.length} scope(s)`, 1);
process.stdout.write(`${linted.length} verify scope(s) clean\n`);
