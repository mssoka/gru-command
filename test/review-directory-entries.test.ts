import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({
  swap: undefined as undefined | (() => void),
  restore: undefined as undefined | (() => void),
  calls: 0,
  spawns: 0,
  spawnError: null as Error | null,
  overrideInterpreter: null as string | null,
  kills: [] as number[],
  killSignals: [] as string[],
  closed: [] as Promise<void>[],
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      seam.calls += 1;
      if (seam.spawnError !== null) throw seam.spawnError;
      const index = seam.spawns;
      seam.spawns += 1;
      seam.kills.push(0);
      seam.killSignals.push('');
      seam.swap?.();
      const child = seam.overrideInterpreter === null
        ? actual.spawn(...args)
        : actual.spawn(seam.overrideInterpreter, ...args.slice(1) as Parameters<typeof actual.spawn> extends [unknown, ...infer Rest] ? Rest : never);
      const kill = child.kill.bind(child);
      child.kill = ((...killArgs: Parameters<typeof child.kill>) => {
        seam.kills[index] = (seam.kills[index] ?? 0) + 1;
        seam.killSignals[index] = String(killArgs[0] ?? '');
        return kill(...killArgs);
      }) as typeof child.kill;
      seam.closed.push(new Promise<void>((resolveClosed) => {
        child.once('close', () => resolveClosed());
      }));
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
  seam.calls = 0;
  seam.spawns = 0;
  seam.spawnError = null;
  seam.overrideInterpreter = null;
  seam.kills.length = 0;
  seam.killSignals.length = 0;
  seam.closed.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function shellTool(directory: string, name: string, body: string): string {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function scanFixture(prefix: string): { readonly root: string; readonly tools: string; readonly fd: number } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const tools = mkdtempSync(join(tmpdir(), `${prefix}tool-`));
  roots.push(root, tools);
  writeFileSync(join(root, 'checked.js'), 'public code');
  return { root, tools, fd: openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW) };
}

function openFdCount(): number {
  return readdirSync(existsSync('/proc/self/fd') ? '/proc/self/fd' : '/dev/fd').length;
}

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

it('keeps timers ticking during a slow directory scan', async (context) => {
  const { reviewDirectoryTree, reviewPythonExecutable } = await import('../src/runtime/review-directory-entries.js');
  let python: string;
  try { python = reviewPythonExecutable(); }
  catch (error) {
    if (process.platform === 'linux') context.skip('python3 is not available on PATH for the Python scan driver');
    throw error;
  }
  const { tools, fd } = scanFixture('gru-slow-scan-');
  const wrapper = shellTool(tools, 'slow-python.sh', `sleep 0.6\nexec '${python.replaceAll("'", "'\\''")}' "$@"`);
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

it('kills a scan child at its timeout, rejects once, and closes the child', async () => {
  const { reviewDirectoryTree } = await import('../src/runtime/review-directory-entries.js');
  const { tools, fd } = scanFixture('gru-scan-timeout-');
  const wrapper = shellTool(tools, 'sleep.sh', 'exec sleep 30');
  const index = seam.closed.length;
  try {
    await expect(reviewDirectoryTree(fd, wrapper, false, undefined, { timeoutMs: 50 }))
      .rejects.toThrow('Darwin review dependency directory enumeration failed');
    await seam.closed[index];
    expect(seam.kills[index]).toBe(1);
    expect(seam.killSignals[index]).toBe('SIGKILL');
  } finally { closeSync(fd); }
});

it('kills a scan child that exceeds the output cap and rejects', async () => {
  const { reviewDirectoryTree } = await import('../src/runtime/review-directory-entries.js');
  const { tools, fd } = scanFixture('gru-scan-cap-');
  const wrapper = shellTool(tools, 'flood.sh', 'exec cat /dev/zero');
  const index = seam.closed.length;
  try {
    await expect(reviewDirectoryTree(fd, wrapper))
      .rejects.toThrow('Darwin review dependency directory enumeration failed');
    await seam.closed[index];
    expect(seam.kills[index]).toBe(1);
    expect(seam.killSignals[index]).toBe('SIGKILL');
  } finally { closeSync(fd); }
});

it('rejects a non-zero scan exit without signalling the exited child', async () => {
  const { reviewDirectoryTree } = await import('../src/runtime/review-directory-entries.js');
  const { tools, fd } = scanFixture('gru-scan-nonzero-');
  const wrapper = shellTool(tools, 'fail.sh', 'exit 7');
  const index = seam.closed.length;
  try {
    await expect(reviewDirectoryTree(fd, wrapper))
      .rejects.toThrow('Darwin review dependency directory enumeration failed');
    await seam.closed[index];
    expect(seam.kills[index]).toBe(0);
  } finally { closeSync(fd); }
});

it('rejects a scan that returns invalid JSON and closes the child', async () => {
  const { reviewDirectoryTree } = await import('../src/runtime/review-directory-entries.js');
  const { tools, fd } = scanFixture('gru-scan-json-');
  const wrapper = shellTool(tools, 'bad-json.sh', "printf 'not json'");
  const index = seam.closed.length;
  try {
    await expect(reviewDirectoryTree(fd, wrapper))
      .rejects.toThrow('Darwin review dependency directory enumeration returned invalid JSON');
    await seam.closed[index];
  } finally { closeSync(fd); }
});

it('aborts a scan child with SIGKILL, rejects with the abort reason, and never spawns on a pre-aborted signal', async () => {
  const { reviewDirectoryTree } = await import('../src/runtime/review-directory-entries.js');
  const { tools, fd } = scanFixture('gru-scan-abort-');
  const wrapper = shellTool(tools, 'sleep.sh', 'exec sleep 30');
  const controller = new AbortController();
  const reason = new Error('review setup superseded');
  const index = seam.closed.length;
  try {
    const pending = reviewDirectoryTree(fd, wrapper, false, undefined, { signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await seam.closed[index];
    expect(seam.kills[index]).toBe(1);
    expect(seam.killSignals[index]).toBe('SIGKILL');
    const pre = new AbortController();
    pre.abort(reason);
    const before = seam.spawns;
    await expect(reviewDirectoryTree(fd, wrapper, false, undefined, { signal: pre.signal })).rejects.toBe(reason);
    expect(seam.spawns).toBe(before);
  } finally { closeSync(fd); }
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

it('closes held descriptors when an async identity proof rejects', async () => {
  const { reviewRuntimeVersionAsync } = await import('../src/runtime/review-build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-review-fd-reject-'));
  roots.push(root);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(root, 'dist', 'review-dependency-identity.json'), '{');
  const before = openFdCount();
  await expect(reviewRuntimeVersionAsync(root)).rejects.toThrow('review dependency identity is invalid');
  expect(openFdCount()).toBe(before);
});

it.skipIf(process.platform !== 'darwin')('closes held descriptors when a directory scan rejects', async () => {
  const { reviewRuntimeVersionAsync } = await import('../src/runtime/review-build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-review-fd-scan-reject-'));
  roots.push(root);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(root, 'dist', 'review-dependency-identity.json'), JSON.stringify({
    schemaVersion: 1, dependencySha256: 'a'.repeat(64),
  }));
  seam.spawnError = new Error('spawn failed');
  const before = openFdCount();
  await expect(reviewRuntimeVersionAsync(root)).rejects.toThrow('Darwin review dependency directory enumeration failed');
  expect(openFdCount()).toBe(before);
});

it('refuses an async identity proof whose signal is already aborted', async () => {
  const { reviewRuntimeVersionAsync } = await import('../src/runtime/review-build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-review-pre-abort-'));
  roots.push(root);
  const controller = new AbortController();
  const reason = new Error('identity already superseded');
  controller.abort(reason);
  const before = seam.spawns;
  await expect(reviewRuntimeVersionAsync(root, { signal: controller.signal })).rejects.toBe(reason);
  expect(seam.spawns).toBe(before);
});

it.skipIf(process.platform !== 'darwin')('forwards the abort signal through the async identity proof and unwinds its descriptors', async () => {
  const { reviewRuntimeVersionAsync } = await import('../src/runtime/review-build-identity.js');
  const root = mkdtempSync(join(tmpdir(), 'gru-review-scan-abort-'));
  const tools = mkdtempSync(join(tmpdir(), 'gru-review-scan-abort-tool-'));
  roots.push(root, tools);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: {} }));
  writeFileSync(join(root, 'dist', 'review-dependency-identity.json'), JSON.stringify({
    schemaVersion: 1, dependencySha256: 'a'.repeat(64),
  }));
  const wrapper = shellTool(tools, 'sleep.sh', 'exec sleep 30');
  seam.overrideInterpreter = wrapper;
  const controller = new AbortController();
  const reason = new Error('identity scan superseded');
  const before = openFdCount();
  const index = seam.closed.length;
  const pending = reviewRuntimeVersionAsync(root, { signal: controller.signal });
  await vi.waitFor(() => { expect(seam.spawns).toBe(index + 1); });
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  await seam.closed[index];
  expect(seam.kills[index]).toBe(1);
  expect(seam.killSignals[index]).toBe('SIGKILL');
  expect(openFdCount()).toBe(before);
});
