import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ swap: undefined as undefined | (() => void), restore: undefined as undefined | (() => void), calls: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      seam.calls += 1;
      seam.swap?.();
      const child = actual.spawn(...args);
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        seam.restore?.();
      };
      child.once('close', restore);
      child.once('error', restore);
      return child;
    }) as typeof actual.spawn,
    spawnSync: ((...args: Parameters<typeof actual.spawnSync>) => {
      seam.calls += 1;
      seam.swap?.();
      try { return actual.spawnSync(...args); }
      finally { seam.restore?.(); }
    }) as typeof actual.spawnSync,
  };
});

const roots: string[] = [];
afterEach(() => {
  seam.swap = undefined;
  seam.restore = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== 'darwin')('skips a non-executable earlier PATH python but refuses an explicitly invalid pin', async () => {
  const { reviewPythonExecutable } = await import('../src/runtime/review-directory-entries.js');
  const working = reviewPythonExecutable();
  const root = mkdtempSync(join(tmpdir(), 'gru-python-path-'));
  roots.push(root);
  const first = join(root, 'first');
  mkdirSync(first);
  writeFileSync(join(first, 'python3'), 'not executable', { mode: 0o644 });
  expect(reviewPythonExecutable({ PATH: `${first}:${dirname(working)}` })).toBe(realpathSync(working));
  expect(() => reviewPythonExecutable({ PATH: dirname(working),
    GRU_COMMAND_REVIEW_PYTHON: join(first, 'python3') })).toThrow('usable pinned Python 3 executable');
});

it.skipIf(process.platform !== 'darwin')('refuses executable shims even when they dispatch to a working Python', async () => {
  const { reviewPythonExecutable } = await import('../src/runtime/review-directory-entries.js');
  const python = reviewPythonExecutable();
  const root = mkdtempSync(join(tmpdir(), 'gru-python-shim-'));
  roots.push(root);
  const shim = join(root, 'python3');
  writeFileSync(shim, `#!/bin/sh\nexec "${python}" "$@"\n`, { mode: 0o755 });
  expect(() => reviewPythonExecutable({ GRU_COMMAND_REVIEW_PYTHON: shim }))
    .toThrow('usable pinned Python 3 executable');
  expect(() => reviewPythonExecutable({ PATH: `${root}:${dirname(python)}` }))
    .toThrow('usable pinned Python 3 executable');
});

it.skipIf(process.platform !== 'darwin')('enumerates only the inherited checked directory during a pathname swap-and-restore', async () => {
  const { reviewDirectoryTree, checkedReviewDirectoryEntries } = await import('../src/runtime/review-directory-entries.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-fd-swap-'));
  roots.push(root);
  const original = join(root, 'installed');
  const moved = join(root, 'checked-inode');
  const outside = join(root, 'outside');
  mkdirSync(original);
  mkdirSync(outside);
  writeFileSync(join(original, 'checked.js'), 'public code');
  writeFileSync(join(outside, 'credential-looking-secret.js'), 'never hash');
  const fd = openSync(original, constants.O_RDONLY | constants.O_NOFOLLOW);
  seam.swap = () => { renameSync(original, moved); symlinkSync(outside, original); };
  seam.restore = () => { rmSync(original); renameSync(moved, original); };
  try {
    const before = seam.calls;
    const listing = await reviewDirectoryTree(fd);
    expect(seam.calls).toBe(before + 1);
    expect(listing.get('')?.names).toEqual(['checked.js']);
    expect([...listing.values()].flatMap((entry) => entry.names)).not.toContain('credential-looking-secret.js');
    // Rename changes the directory ctime, so even its old checked entries
    // cannot be credited after restoring the pathname.
    expect(() => checkedReviewDirectoryEntries(fd, listing.get(''))).toThrow('directory changed');
  } finally { closeSync(fd); }
});

it('keeps timers ticking during a slow directory scan', async () => {
  const { reviewDirectoryTree, reviewPythonExecutable } = await import('../src/runtime/review-directory-entries.js');
  const python = reviewPythonExecutable();
  const root = mkdtempSync(join(tmpdir(), 'gru-slow-scan-'));
  const tools = mkdtempSync(join(tmpdir(), 'gru-slow-scan-tool-'));
  roots.push(root, tools);
  writeFileSync(join(root, 'checked.js'), 'public code');
  const wrapper = join(tools, 'slow-python.sh');
  const quoted = `'${python.replaceAll("'", "'\\''")}'`;
  writeFileSync(wrapper, `#!/bin/sh\nsleep 0.6\nexec ${quoted} "$@"\n`, { mode: 0o755 });
  const fd = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW);
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  try {
    const started = Date.now();
    const listing = await reviewDirectoryTree(fd, wrapper);
    expect(Date.now() - started).toBeGreaterThanOrEqual(500);
    expect(listing.get('')?.names).toEqual(['checked.js']);
  } finally {
    clearInterval(timer);
    closeSync(fd);
  }
  expect(ticks).toBeGreaterThan(0);
});

it('gives the async identity scan the same digest as the sync driver', async () => {
  const { reviewRuntimeVersion, reviewRuntimeVersionAsync } = await import('../src/runtime/review-build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-review-parity-'));
  roots.push(root);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(root, 'dist', 'review-dependency-identity.json'), JSON.stringify({
    schemaVersion: 1, dependencySha256: 'a'.repeat(64),
  }));
  const syncVersion = reviewRuntimeVersion(root);
  const asyncVersion = await reviewRuntimeVersionAsync(root);
  expect(asyncVersion).toBe(syncVersion);
  expect(asyncVersion).toMatch(/^[a-f0-9]{64}$/u);
  writeFileSync(join(root, 'dist', 'main.js'), 'export const changed = true;\n');
  expect(await reviewRuntimeVersionAsync(root)).not.toBe(asyncVersion);
});
