import { execFileSync } from 'node:child_process';
import { closeSync, constants as fsConstants, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RollController } from '../src/roll/controller.js';
import { readRollMarker, readRollState } from '../src/roll/state.js';
import {
  createFreezeRestart,
  startPoolFreezeWatchdog,
  type FreezeRestartOutcome,
} from '../src/supervision/pool-freeze.js';

const FIFOS = process.platform === 'darwin' || process.platform === 'linux';

describe('pool freeze self-restart against a really jammed pool', () => {
  it.skipIf(!FIFOS)('detects the jam with the real pool, timers and loop, and rolls to the swap without needing the pool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gru-pool-freeze-real-'));
    const dataDir = join(root, 'instance');
    const repoRoot = join(root, 'deploy');
    mkdirSync(dataDir, { recursive: true });
    for (const artifact of [
      'dist/main.js', 'dist/wizard/main.js', 'dist/cli/config-generate.js', 'dist/cli/service.js',
      'dist/runtime/review-mcp-server.mjs', 'resources/perkins-code-review/policy.json',
      'tools/verify-perkins-resource.mjs', 'web/dist/index.html',
    ]) {
      mkdirSync(dirname(join(repoRoot, artifact)), { recursive: true });
      writeFileSync(join(repoRoot, artifact), 'fixture\n', 'utf-8');
    }
    const sha = 'e'.repeat(40);
    writeFileSync(join(repoRoot, 'dist', 'build-rev.json'), `${JSON.stringify({ rev: sha, committedAt: '2026-11-30T00:00:00.000Z', builtAt: '2026-11-30T00:00:00.000Z' })}\n`, 'utf-8');

    // Park every libuv pool thread in open(2) on a FIFO nobody writes to.
    // From JavaScript this is the freeze: work handed to the pool never
    // comes back. Any pool use on the restart path would now wait for ever
    // and time this test out.
    const poolSize = Math.max(4, Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) || 4);
    const fifos = Array.from({ length: poolSize }, (_value, index) => join(root, `fifo-${index}`));
    for (const fifo of fifos) execFileSync('mkfifo', [fifo]);
    const parked = fifos.map((fifo) => open(fifo, 'r'));
    const logs: string[] = [];
    let released = false;
    let watchdog: { stop(): void } | null = null;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      // A FIFO opened read-write never blocks, and lets its parked reader through.
      const writers = fifos.map((fifo) => openSync(fifo, fsConstants.O_RDWR | fsConstants.O_NONBLOCK));
      for (const handle of await Promise.all(parked)) await handle.close();
      for (const fd of writers) closeSync(fd);
    };
    try {
      // The pool threads start on first use; give each its open(2).
      await new Promise((resolve) => setTimeout(resolve, 500));

      const swaps: string[] = [];
      const controller = new RollController({
        dataDir,
        repoRoot,
        drainTimeoutMs: 900_000,
        probeInFlight: async () => [],
        readBuiltSha: () => sha,
        newId: () => 'roll-freeze-real',
        onSwap: (state) => { swaps.push(state.rollId); },
      });
      const restart = createFreezeRestart({
        enabled: () => true,
        roll: (input) => controller.roll(input),
        lastRoll: () => readRollState(dataDir),
        notifyUnrecovered: (notice) => { throw new Error(`unexpected owner notice: ${notice.detail}`); },
      });
      const outcome = await new Promise<FreezeRestartOutcome>((resolve, reject) => {
        watchdog = startPoolFreezeWatchdog({
          intervalMs: 25,
          confirmChecks: 3,
          onFrozen: (freeze) => {
            expect(freeze.checks).toBe(3);
            restart(freeze).then(resolve, reject);
          },
          log: (_level, msg) => { logs.push(msg); },
        });
      });

      expect(outcome).toEqual({ outcome: 'restarting', rollId: 'roll-freeze-real' });
      expect(swaps).toEqual(['roll-freeze-real']);
      expect(readRollMarker(dataDir)).toMatchObject({ rollId: 'roll-freeze-real', requestedBy: 'freeze-watchdog', toSha: sha });
      expect(logs).toContain('thread pool has not answered a no-op job — watching');
      expect(logs).toContain('thread pool frozen: a no-op job never came back');
      expect(logs).not.toContain('thread pool answered again');

      // The pool comes back: the same pending job is delivered and seen.
      await release();
      const deadline = Date.now() + 10_000;
      while (!logs.includes('thread pool answered again') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(logs).toContain('thread pool answered again');
    } finally {
      (watchdog as { stop(): void } | null)?.stop();
      await release();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
