import { execFileSync, spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RollController } from '../src/roll/controller.js';
import { readRollMarker, readRollState } from '../src/roll/state.js';
import {
  createFreezeRestart,
  startPoolFreezeWatchdog,
  type FreezeRestartOutcome,
  type PoolFreeze,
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
      const reported: PoolFreeze[] = [];
      const outcome = await new Promise<FreezeRestartOutcome>((resolve, reject) => {
        watchdog = startPoolFreezeWatchdog({
          intervalMs: 25,
          confirmChecks: 3,
          onFrozen: (freeze) => {
            reported.push(freeze);
            if (reported.length === 1) restart(freeze).then(resolve, reject);
          },
          log: (_level, msg) => { logs.push(msg); },
        });
      });

      expect(reported[0]?.checks).toBe(3);
      // Every pool thread is held elsewhere, so none ever took the job.
      expect(reported[0]?.jobRan).toBe(false);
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

  it.skipIf(!FIFOS)('a shutdown during a freeze ends the process although every pool thread is stuck', async () => {
    // The compiled modules, run in a child whose pool threads are all
    // parked: an ordinary stop through the whole shutdown seam, with the
    // exit main gives it, asking the real watchdog. With `process.exit` as
    // the exit the child never leaves (Node joins the pool threads on
    // exit), and this test fails on its bound.
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const modules = ['dist/supervision/pool-freeze.js', 'dist/service-shutdown.js'].map((file) => join(repoRoot, file));
    for (const file of modules) {
      if (!existsSync(file)) throw new Error(`${file} is missing — run npm run build first`);
    }
    const root = mkdtempSync(join(tmpdir(), 'gru-pool-freeze-exit-'));
    const script = join(root, 'child.mjs');
    writeFileSync(script, [
      "import { execFileSync } from 'node:child_process';",
      "import { open } from 'node:fs/promises';",
      "import { join } from 'node:path';",
      `import { createFreezeAwareExit, startPoolFreezeWatchdog } from ${JSON.stringify(pathToFileURL(modules[0]!).href)};`,
      `import { startServiceShutdown } from ${JSON.stringify(pathToFileURL(modules[1]!).href)};`,
      "const poolSize = Math.max(4, Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) || 4);",
      'for (let index = 0; index < poolSize; index += 1) {',
      "  const fifo = join(process.argv[2], `fifo-${index}`);",
      "  execFileSync('mkfifo', [fifo]);",
      "  open(fifo, 'r').catch(() => {});",
      '}',
      '// The pool threads start on first use; give each its open(2) before',
      "// the watchdog's job queues behind them.",
      'setTimeout(() => {',
      '  const watchdog = startPoolFreezeWatchdog({ intervalMs: 20, onFrozen: () => {} });',
      '  const waiting = setInterval(() => {',
      '    if (!watchdog.unanswered()) return;',
      '    clearInterval(waiting);',
      "    process.stdout.write('leaving\\n');",
      '    startServiceShutdown({',
      "      signal: 'SIGTERM',",
      '      exitCode: 0,',
      '      logger: { info() {}, error() {} },',
      '      // A handle makes the whole stage chain run, to its normal end.',
      '      state: { handle: { stop: async () => {} } },',
      '      serviceStop: new AbortController(),',
      '      exit: createFreezeAwareExit({ hard: () => watchdog.unanswered() }),',
      '    });',
      '  }, 20);',
      '}, 500);',
      '',
    ].join('\n'), 'utf-8');
    try {
      const child = spawn(process.execPath, [script, root], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
      const ended = await new Promise<{ code: number | null; signal: string | null; hung: boolean }>((resolve) => {
        const bound = setTimeout(() => {
          child.kill('SIGKILL');
          resolve({ code: null, signal: null, hung: true });
        }, 15_000);
        child.on('exit', (code, signal) => {
          clearTimeout(bound);
          resolve({ code, signal, hung: false });
        });
      });
      // stderr is context for a failure only: Node prints its own warnings there.
      expect({ ...ended, stdout }, stderr).toEqual({ code: null, signal: 'SIGKILL', hung: false, stdout: 'leaving\n' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
