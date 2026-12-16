import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * How the #427 tests prove a git call ran off the event loop: a `git` shim
 * that makes chosen calls slow, and a timer that measures how long the loop
 * was held. A call made on the loop holds the timer for the whole delay.
 */

/** The git every shim runs, found before any shim is on PATH. */
export const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();

export interface GitShim {
  /** The arguments of each git call made through the shim, in order. */
  readonly calls: () => readonly string[];
  /** Take the shim off PATH and delete it. */
  readonly restore: () => void;
}

/** Put a `git` first on PATH that logs each call's arguments and runs
 * `script` (shell, `$1`… the arguments) before the real git. */
export function installGitShim(script: string): GitShim {
  const dir = mkdtempSync(join(tmpdir(), 'gru-git-shim-'));
  const log = join(dir, 'calls.log');
  writeFileSync(join(dir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${script}\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
  const path = process.env['PATH'] ?? '';
  process.env['PATH'] = `${dir}:${path}`;
  return {
    calls: () => (existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter((line) => line !== '') : []),
    restore: () => {
      process.env['PATH'] = path;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Run `run` with a 20 ms timer ticking: how long it took, and the longest
 * the timer waited between ticks (what the event loop was blocked for). */
export async function ticking(run: () => Promise<unknown>): Promise<{ readonly took: number; readonly longest: number }> {
  const started = Date.now();
  let last = started;
  let longest = 0;
  const ticker = setInterval(() => {
    const now = Date.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 20);
  try {
    await run();
  } finally {
    clearInterval(ticker);
  }
  return { took: Date.now() - started, longest: Math.max(longest, Date.now() - last) };
}
