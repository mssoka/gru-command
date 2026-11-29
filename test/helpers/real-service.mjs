#!/usr/bin/env node
/**
 * Boots the REAL service (dist/main.js) with a hermetic instance for
 * real-socket tests: a throwaway GRU_COMMAND_HOME holding a real config
 * (auth token, fixed host/port, claude-code runtime) and a PATH whose
 * `claude` resolves to the offline CLI double (test/helpers/claude-double.mjs).
 *
 * Everything on the wire is real — config load, token hash auth, the
 * /ws frame contract, static serving of web/dist — except the agent
 * binary, which is the suite's proven stream-json double. Never any
 * network.
 *
 * Two entry points:
 *   import { startRealService } from './helpers/real-service.mjs'
 *   node test/helpers/real-service.mjs            (manual/standalone boot)
 * CLI knobs: REAL_SERVICE_PORT, REAL_SERVICE_TOKEN (defaults shared with
 * web/playwright.config.ts and web/e2e/real-server.spec.ts).
 *
 * `reviewEnabled` (default true) writes `[review] enabled`. Chat-shaped
 * suites pass `false`: a review-enabled instance with no Perkins App
 * bundle correctly raises the owner-required
 * `perkins-app-bundle-missing` boot notice (issue #444), and that notice
 * rides the next chat turn as owner context — unrelated to a socket or
 * wake assertion.
 */

import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { get as httpGet } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { markFixtureStep, trackChildProcess } from './harness-diagnostics.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
export const REAL_SERVICE_PORT = Number(process.env.REAL_SERVICE_PORT ?? 7790);
export const REAL_SERVICE_TOKEN = process.env.REAL_SERVICE_TOKEN ?? 'e2e-real-pairing-token';

/** The documented instance port (src/config.ts DEFAULT_INSTANCE_PORT): the
 *  one port a test-spawned service must NEVER bind (owner incident
 *  2026-09-23). Duplicated as a literal — this helper is plain JS and the
 *  guard test pins the two against each other. */
export const INSTANCE_PORT = 7665;

/**
 * The harness-side leg of the port-squat prevention: every test/e2e
 * service port must be ephemeral (0) or an explicit high-range override.
 * Refuses privileged ports and the instance port outright, so no harness
 * knob can ever point a spawned service at the real instance's address.
 */
export function assertSafeTestServicePort(port, label = 'test service') {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    failLoud(`${label}: port must be an integer 0-65535, got ${String(port)}`);
  }
  if (port === INSTANCE_PORT) {
    failLoud(
      `${label}: refusing the instance port ${INSTANCE_PORT} — spawn with an ephemeral port (0) ` +
        'or a high-range explicit REAL_SERVICE_PORT override',
    );
  }
  if (port !== 0 && port < 1024) {
    failLoud(`${label}: refusing privileged port ${port} — use 0 or a high-range explicit override`);
  }
}

/** A TCP port the OS confirms free right now (race-tolerant for tests). */
export function pickFreePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
    probe.on('error', reject);
  });
}

function failLoud(message) {
  process.stderr.write(`real-service: ${message}\n`);
  throw new Error(message);
}

/** Extract the bound port from the service's JSON log stream (stderr). */
export function parseListeningPort(stderrText) {
  for (const line of stderrText.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const record = JSON.parse(line);
      if (record.msg === 'listening' && typeof record.port === 'number') return record.port;
    } catch {
      /* not a JSON line — ignore */
    }
  }
  return null;
}

/** Resolves true once /health answers 2xx (never throws; 1s cap so a
 *  hung response can never stall the boot loop past its deadline). */
function healthOk(baseUrl) {
  return new Promise((resolveCheck) => {
    const request = httpGet(`${baseUrl}/health`, (res) => {
      res.resume();
      resolveCheck(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
    });
    request.on('error', () => resolveCheck(false));
    request.setTimeout(1_000, () => request.destroy(new Error('health check timeout')));
  });
}

/**
 * Start the real service and resolve once /health answers.
 *
 * Ownership: a boot that CREATED its tmp home/workspace removes them on
 * stop(); a boot handed `home`/`workspace` (restart with durable state)
 * never deletes either — the caller owns them.
 *
 * @returns {{ child, home: string, workspace: string, port: number,
 *             token: string, baseUrl: string, stop: () => Promise<void> }}
 */
export async function startRealService({
  port = REAL_SERVICE_PORT,
  token = REAL_SERVICE_TOKEN,
  keepHome = false,
  requireWebDist = true,
  home: existingHome,
  workspace: existingWorkspace,
  managedRepos = [],
  model = 'anthropic/claude-sonnet-4-5',
  decisionsEnabled = false,
  decisionSurfaceMode,
  decisionKey,
  nodeImport,
  notifyWake,
  reviewEnabled = true,
  extraEnv = {},
  extraConfig = [],
  captureOutput = false,
  keepConfig = false,
} = {}) {
  // Port-squat prevention: ephemeral or an explicit high-range override —
  // never the instance port, never privileged.
  assertSafeTestServicePort(port, 'startRealService');
  const mainJs = join(REPO_ROOT, 'dist', 'main.js');
  if (!existsSync(mainJs)) {
    failLoud(`dist/main.js not found — run \`npm run build\` at the repo root first (tried ${mainJs})`);
  }
  // The UI matters for browser smoke (the service serves web/dist);
  // raw-socket tests never load a page and may run without it.
  if (requireWebDist && !existsSync(join(REPO_ROOT, 'web', 'dist', 'index.html'))) {
    failLoud('web/dist/index.html not found — run `npm run build:web` first');
  }

  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'gru-command-real-e2e-'));
  const workspace = existingWorkspace ?? mkdtempSync(join(tmpdir(), 'gru-command-real-ws-'));
  const ownsDirs = existingHome === undefined;
  // `claude` on PATH → the offline CLI double (tracked 0755, so the
  // symlink is executable as-is — never chmod the repo file). Idempotent:
  // a restart reuses the same home.
  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true });
  rmSync(join(binDir, 'claude'), { force: true });
  symlinkSync(join(HERE, 'claude-double.mjs'), join(binDir, 'claude'));

  // A restart with `keepConfig` boots on the file exactly as the previous
  // boot left it.
  if (!keepConfig) writeFileSync(
    join(home, 'config.toml'),
    [
      `workspace_root = "${workspace}"`,
      `managed_repos = ${JSON.stringify(managedRepos)}`,
      '[server]',
      'host = "127.0.0.1"',
      `port = ${port}`,
      '[auth]',
      `token = "${token}"`,
      '[runtimes]',
      'default = "claude-code"',
      '[models]',
      // Model capability comes from the same cached Model.input metadata
      // production uses (B1). Tests can select an unknown/text-only ref to
      // exercise the conservative decline through the real service.
      `default = "${model}"`,
      ...(decisionsEnabled ? ['[decisions.jev]', 'enabled = true'] : []),
      ...(decisionSurfaceMode !== undefined
        ? ['[decisions.surfaces.event_triage]', `mode = ${JSON.stringify(decisionSurfaceMode)}`]
        : []),
      // Wake-on-alert tests need the policy ON (the default in production,
      // explicit here so the hermetic config pins the behavior).
      ...(notifyWake !== undefined
        ? ['[chat]', `notify_wake = ${JSON.stringify(notifyWake)}`, 'wake_min_interval_ms = 0']
        : []),
      '[review]',
      `enabled = ${reviewEnabled}`,
      ...extraConfig,
      '',
    ].join('\n'),
    'utf-8',
  );
  // Owner-only like the wizard writes it: the file holds the pairing token,
  // and the service refuses [env] values in a file others can read.
  chmodSync(join(home, 'config.toml'), 0o600);

  if (decisionKey !== undefined) {
    const provisionEnv = { ...process.env, GRU_COMMAND_HOME: home };
    delete provisionEnv.OPENROUTER_API_KEY;
    const provisioned = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'dist', 'decisions', 'cli.js'), 'credentials', 'set', '--stdin'],
      { cwd: REPO_ROOT, env: provisionEnv, input: `${decisionKey}\n`, encoding: 'utf8' },
    );
    if (provisioned.status !== 0) failLoud(`decision credential provisioning failed: ${provisioned.stderr}`);
  }

  const childEnv = {
    ...process.env,
    ...extraEnv,
    GRU_COMMAND_HOME: home,
    // The explicit override the worktree listen-port guard requires for a
    // fixed port (src/service-port-guard.ts). Port 0 rides along harmlessly.
    GRU_SERVICE_PORT: String(port),
    PATH: `${binDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
  };
  delete childEnv.OPENROUTER_API_KEY;
  if (nodeImport !== undefined) {
    childEnv.NODE_OPTIONS = `${childEnv.NODE_OPTIONS ?? ''} --import=${nodeImport}`.trim();
  }
  const child = spawn(process.execPath, [mainJs], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
  });
  // Fixture-owned child: the diagnostics scope (when a test is active)
  // records pid/exit state and a bounded stderr tail for timeouts.
  trackChildProcess(child, { label: 'gru-command service (dist/main.js)' });
  // Keep the spawn failure observable to the boot loops below; tracking
  // attaches its own error listener, so without this a failed spawn would
  // surface only as a 20s "never answered /health" deadline.
  let spawnError = null;
  child.once('error', (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });
  let stderrTail = '';
  // Full stdout + stderr only on request (what launchd keeps as
  // launchd.{out,err}.log); otherwise drained so the pipe never wedges.
  let captured = '';
  child.stdout.on('data', (chunk) => {
    if (captureOutput) captured += chunk;
  });
  if (captureOutput) child.stderr.on('data', (chunk) => { captured += chunk; });
  child.stderr.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-4000);
  });
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));

  // Port 0 = ephemeral: discover the OS-assigned port from the service's
  // own `listening` log line before polling /health.
  //
  // Boot budget (shared-host headroom): the full suite runs beside
  // dispatched job lanes and service housekeeping that sit OUTSIDE the
  // verify scheduler's pool pin (see vitest.config.ts), and under that
  // co-tenant load a spawned service can take well over the old 20 s
  // from spawn to first /health answer — witnessed on the shared host
  // with the ledger-ready log landing inside the old window while the
  // health poll was still unpaid. The two waits have SEPARATE deadlines
  // (a slow discovery can never starve the health poll), and their sum
  // (20 s + 60 s = 80 s) fits inside the booting suites' 90 s ceilings,
  // so a genuinely wedged boot always fails loud HERE — never as a
  // vitest timeout cut.
  const DISCOVERY_DEADLINE_MS = 20_000;
  const HEALTH_DEADLINE_MS = 60_000;
  const discoveryDeadline = Date.now() + DISCOVERY_DEADLINE_MS;
  if (port === 0) {
    let discovered = null;
    while (discovered === null) {
      discovered = parseListeningPort(stderrTail);
      if (discovered !== null) break;
      if (spawnError !== null) {
        cleanup();
        failLoud(`service failed to spawn: ${spawnError.message}`);
      }
      if (child.exitCode !== null) {
        cleanup();
        failLoud(`service exited before listening (code ${child.exitCode})\n${stderrTail}`);
      }
      if (Date.now() > discoveryDeadline) {
        child.kill('SIGKILL');
        cleanup();
        failLoud(`service never reported a listening port (ephemeral config)\n${stderrTail}`);
      }
      await delay(100);
    }
    port = discovered;
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const healthDeadline = Date.now() + HEALTH_DEADLINE_MS;
  for (;;) {
    if (spawnError !== null) {
      cleanup();
      failLoud(`service failed to spawn: ${spawnError.message}`);
    }
    if (child.exitCode !== null) {
      cleanup();
      failLoud(`service exited during boot (code ${child.exitCode})\n${stderrTail}`);
    }
    if (await healthOk(baseUrl)) break;
    if (Date.now() > healthDeadline) {
      child.kill('SIGKILL');
      cleanup();
      failLoud(`service never answered /health on ${baseUrl}\n${stderrTail}`);
    }
    await delay(100);
  }
  markFixtureStep(`real service answered /health on port ${port}`);

  function cleanup() {
    // keepHome = "this boot's dirs survive stop()" (the e2e restart flow
    // hands them to the next boot and removes them in its afterAll);
    // a boot handed home/workspace owns neither and never deletes them.
    if (ownsDirs && !keepHome) {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  }

  async function stop() {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(5000).then(() => undefined)]);
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    cleanup();
  }

  const output = () => {
    if (!captureOutput) failLoud('output() needs startRealService({ captureOutput: true })');
    return captured;
  };

  return { child, home, workspace, port, token, baseUrl, stop, output };
}

// ---------------------------------------------------------------------------
// CLI entry (playwright webServer): run until SIGTERM/SIGINT.
// ---------------------------------------------------------------------------

const isCli = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const service = await startRealService();
  process.stdout.write(
    `gru-command REAL service (hermetic) listening on ${service.baseUrl} ` +
      `(token: ${service.token}, runtime: claude-code double)\n`,
  );
  const shutdown = () => {
    void service.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
