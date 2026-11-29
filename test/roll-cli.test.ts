import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig, type GruCommandConfig } from '../src/config.js';
import {
  dialHost,
  formatVersion,
  parseServiceArgs,
  runServiceCli,
  runVersionCli,
  serviceBaseUrl,
  type ServiceCliDeps,
  type VersionInfo,
} from '../src/cli/service.js';
import type { RollState } from '../src/roll/state.js';
import { VERSION } from '../src/version.js';

/**
 * `gru roll` / `gru restart`: argument contract, service URL resolution, and the
 * follow loop — accepted → phase transitions → done → /health build-sha
 * verification. Exit 0 means the relaunched service really reports the
 * target build; every ambiguity (refused, failed, unreachable, unverified
 * timeout) is non-zero.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tempConfig(): GruCommandConfig {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-roll-cli-'));
  cleanupDirs.push(dir);
  writeFileSync(
    join(dir, 'config.toml'),
    '[server]\nhost = "0.0.0.0"\nport = 7665\n[auth]\ntoken = "cli-test-token"\n',
    'utf-8',
  );
  return loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
}

function rollState(phase: RollState['phase'], toSha = 'b'.repeat(40)): RollState {
  return {
    schemaVersion: 1,
    rollId: 'roll-cli-1',
    phase,
    reason: null,
    requestedBy: 'gru-service-cli',
    repoRoot: '/fixture/deploy',
    fromSha: 'a'.repeat(40),
    toSha,
    startedAt: '2026-09-23T00:00:00.000Z',
    updatedAt: '2026-09-23T00:00:00.000Z',
    preflight: null,
    drain: null,
    error: null,
    verify: null,
  };
}

/** A drain record with live progress: `count` in flight, `leftMs` from the
 * service's last check to its deadline (negative = checked past it). */
function drainingState(count: number, leftMs: number, mode?: RollState['mode']): RollState {
  const checkedAt = Date.parse('2026-09-23T00:05:00.000Z');
  return {
    ...rollState('drain'),
    ...(mode === undefined ? {} : { mode }),
    draining: {
      startedAt: '2026-09-23T00:00:00.000Z',
      deadlineAt: new Date(checkedAt + leftMs).toISOString(),
      checkedAt: new Date(checkedAt).toISOString(),
      inFlight: Array.from({ length: count }, (_, index) => ({ kind: 'minion' as const, id: `minion-${index}`, status: 'streaming' })),
    },
  };
}

function doneStateWithPid(pid: number): RollState {
  return {
    ...rollState('done'),
    verify: { at: '2026-09-23T00:01:00.000Z', sha: 'b'.repeat(40), pid, uptimeMs: 1_000 },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(`${JSON.stringify(body)}\n`, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface CliHarness {
  readonly deps: Partial<ServiceCliDeps>;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly requests: string[];
  /** POST bodies, in order. */
  readonly bodies: unknown[];
  readonly clock: { now: number };
}

async function harness(script: {
  post: Response | 'unreachable';
  polls?: readonly (Response | 'unreachable')[];
  health?: Response | 'unreachable';
  /** Listener owners the probe reports (owner incident 2026-09-23). */
  listeners?: readonly { pid: number; command: string }[] | null;
}): Promise<CliHarness> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: string[] = [];
  const bodies: unknown[] = [];
  const clock = { now: 1_000_000 };
  let pollIndex = 0;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
    if (url.endsWith('/api/roll') && requests.filter((r) => r.endsWith('/api/roll')).length === 1) {
      if (script.post === 'unreachable') throw new Error('connect ECONNREFUSED');
      return script.post.clone();
    }
    if (url.endsWith('/health')) {
      if (script.health === 'unreachable') throw new Error('connect ECONNREFUSED');
      return (script.health ?? jsonResponse(200, {})).clone();
    }
    const next = script.polls?.[Math.min(pollIndex, (script.polls?.length ?? 1) - 1)];
    pollIndex += 1;
    if (next === 'unreachable') throw new Error('connect ECONNREFUSED');
    return (next ?? jsonResponse(200, { roll: null })).clone();
  };
  return {
    deps: {
      loadConfig: tempConfig,
      fetchFn,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      sleep: async (ms) => { clock.now += ms; },
      now: () => clock.now,
      probeListeners: async () => script.listeners ?? [],
    },
    stdout,
    stderr,
    requests,
    bodies,
    clock,
  };
}

describe('gru roll argument contract', () => {
  it('rejects a missing command and unknown commands with usage', () => {
    const missing = parseServiceArgs([]);
    expect(missing.ok).toBe(false);
    const unknown = parseServiceArgs(['reload']);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toContain('unknown command');
  });

  it('parses roll flags, including the wait/JSON/reason/timeout forms', () => {
    const parsed = parseServiceArgs(['roll', '--no-wait', '--json', '--reason', 'config edit', '--timeout-ms', '5000']);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.options).toEqual({
        action: 'roll',
        wait: false,
        detach: false,
        json: true,
        reason: 'config edit',
        timeoutMs: 5_000,
      });
    }
  });

  it('rejects bad flag values and unknown flags', () => {
    expect(parseServiceArgs(['roll', '--timeout-ms', '10']).ok).toBe(false);
    expect(parseServiceArgs(['roll', '--timeout-ms', 'soon']).ok).toBe(false);
    expect(parseServiceArgs(['roll', '--reason']).ok).toBe(false);
    expect(parseServiceArgs(['roll', '--frobnicate']).ok).toBe(false);
  });

  it('--help is a clean exit; a bare invocation is usage+error', () => {
    const help = parseServiceArgs(['--help']);
    expect(help.ok).toBe(false);
    if (!help.ok) expect(help.help && help.error === '').toBe(true);
    const bare = parseServiceArgs([]);
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.error).not.toBe('');
  });
});

describe('gru roll target resolution', () => {
  it('dials loopback for wildcard binds and brackets IPv6 hosts', () => {
    expect(dialHost('0.0.0.0')).toBe('127.0.0.1');
    expect(dialHost('127.0.0.1')).toBe('127.0.0.1');
    expect(dialHost('::')).toBe('[::1]');
    expect(dialHost('::1')).toBe('[::1]');
    expect(dialHost('192.168.1.20')).toBe('192.168.1.20');
  });

  it('builds the service URL from the instance config', () => {
    const config = tempConfig();
    expect(serviceBaseUrl(config)).toBe('http://127.0.0.1:7665');
  });
});

describe('gru roll follow loop', () => {
  it('gru restart (#463) is the same follow in restart mode: the body asks for no pull or build', async () => {
    const restartState = (phase: RollState['phase']): RollState => ({ ...rollState(phase), mode: 'restart', fromSha: 'b'.repeat(40) });
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: restartState('preflight') }),
      polls: [jsonResponse(200, { roll: restartState('drain') }), jsonResponse(200, { roll: restartState('done') })],
      health: jsonResponse(200, { build: { rev: 'b'.repeat(40) } }),
    });
    const code = await runServiceCli(['restart', '--reason', 'config edit'], h.deps);
    expect(code).toBe(0);
    expect(h.bodies).toEqual([{ requested_by: 'gru-service-cli', reason: 'config edit', mode: 'restart' }]);
    expect(h.stdout.join('\n')).toContain('preflight: checking the installed build (restart: no pull, no build)');
    expect(h.stdout.join('\n')).toContain(`restarted on build ${'b'.repeat(40)} (verified on /health)`);
    const parsed = parseServiceArgs(['restart', '--no-wait', '--json']);
    expect(parsed.ok && parsed.options.action).toBe('restart');
  });

  it('a restart that cannot reach or authenticate names gru start and the config-edit case', async () => {
    const down = await harness({ post: 'unreachable' });
    expect(await runServiceCli(['restart'], down.deps)).toBe(1);
    expect(down.stderr.join('\n')).toContain('start it with gru start');
    expect(down.stderr.join('\n')).toContain('apply the edit with gru restart --now');
    for (const [command, status] of [['restart', 401], ['restart', 404], ['restart', 503], ['restart', 500], ['roll', 401]] as const) {
      const rejected = await harness({ post: jsonResponse(status, { error: 'refused' }) });
      expect(await runServiceCli([command], rejected.deps)).toBe(1);
      expect(rejected.stderr.join('\n')).toContain('apply the edit with gru restart --now, from a terminal outside the service');
    }
    // Our own validation error is not the config talking; a foreign 400 may be.
    const invalid = await harness({ post: jsonResponse(400, { error: 'bad_request', detail: 'mode must be "update" or "restart"' }) });
    expect(await runServiceCli(['restart'], invalid.deps)).toBe(1);
    expect(invalid.stderr.join('\n')).not.toContain('gru restart --now');
    const foreign = await harness({ post: jsonResponse(400, { message: 'not this API' }) });
    expect(await runServiceCli(['restart'], foreign.deps)).toBe(1);
    expect(foreign.stderr.join('\n')).toContain('gru restart --now');
  });

  it('the drain counts down: in-flight count and time left, a new line when the count changes or once a minute, the --now hint only for a restart', async () => {
    const restart = (phase: RollState['phase']): RollState => ({ ...rollState(phase), mode: 'restart', fromSha: 'b'.repeat(40) });
    const verified = jsonResponse(200, { build: { rev: 'b'.repeat(40) } });
    const drainLines = (out: readonly string[]): string[] => out.filter((line) => line.includes(': drain:'));

    // A restart draining 3 (700 s left), then 2: the count shows within one poll and updates at once.
    const draining = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: restart('preflight') }),
      polls: [
        jsonResponse(200, { roll: drainingState(3, 700_000, 'restart') }),
        jsonResponse(200, { roll: drainingState(2, 698_000, 'restart') }),
        jsonResponse(200, { roll: restart('done') }),
      ],
      health: verified,
    });
    expect(await runServiceCli(['restart'], draining.deps)).toBe(0);
    expect(drainLines(draining.stdout)).toEqual([
      'roll roll-cli-1: drain: 3 still running, 11:40 left — gru restart --now skips the wait',
      'roll roll-cli-1: drain: 2 still running, 11:38 left — gru restart --now skips the wait',
    ]);

    // An update (mode 'update' or absent on older records) gets no --now hint;
    // 3 in flight for about 5 minutes of 2 s polls prints once a minute.
    const steadyPolls = Array.from({ length: 150 }, (_, index) =>
      jsonResponse(200, { roll: drainingState(3, 700_000 - index * 2_000, index === 0 ? 'update' : undefined) }));
    const steady = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [...steadyPolls, jsonResponse(200, { roll: rollState('done') })],
      health: verified,
    });
    expect(await runServiceCli(['roll'], steady.deps)).toBe(0);
    expect(drainLines(steady.stdout)).toEqual([
      'roll roll-cli-1: drain: 3 still running, 11:40 left',
      'roll roll-cli-1: drain: 3 still running, 10:40 left',
      'roll roll-cli-1: drain: 3 still running, 9:40 left',
      'roll roll-cli-1: drain: 3 still running, 8:40 left',
      'roll roll-cli-1: drain: 3 still running, 7:40 left',
    ]);

    // No progress yet (an older service, or the first instant) keeps the
    // generic line; a 2 h bound reads h:mm:ss; a check past the deadline reads 0:00.
    const edges = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: restart('preflight') }),
      polls: [
        jsonResponse(200, { roll: restart('drain') }),
        jsonResponse(200, { roll: drainingState(1, 2 * 3_600_000, 'restart') }),
        jsonResponse(200, { roll: drainingState(2, -5_000, 'restart') }),
        jsonResponse(200, { roll: restart('done') }),
      ],
      health: verified,
    });
    expect(await runServiceCli(['restart'], edges.deps)).toBe(0);
    expect(drainLines(edges.stdout)).toEqual([
      'roll roll-cli-1: drain: waiting for in-flight work to settle…',
      'roll roll-cli-1: drain: 1 still running, 2:00:00 left — gru restart --now skips the wait',
      'roll roll-cli-1: drain: 2 still running, 0:00 left — gru restart --now skips the wait',
    ]);

    // --json carries the countdown as `drain` events on the same cadence.
    const json = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: restart('preflight') }),
      polls: [
        jsonResponse(200, { roll: drainingState(3, 700_000, 'restart') }),
        jsonResponse(200, { roll: drainingState(3, 698_000, 'restart') }),
        jsonResponse(200, { roll: drainingState(2, 696_000, 'restart') }),
        jsonResponse(200, { roll: restart('done') }),
      ],
      health: verified,
    });
    expect(await runServiceCli(['restart', '--json'], json.deps)).toBe(0);
    const events = json.stdout.map((line) => JSON.parse(line) as { event: string; roll: RollState });
    expect(events.map((event) => event.event)).toEqual(['accepted', 'phase', 'drain', 'phase', 'verified']);
    expect(events[2]?.roll.draining?.inFlight).toHaveLength(2);

    // --detach (inside the service, where --now refuses and points back at
    // --detach) keeps the countdown but drops the --now hint.
    const detached = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: restart('preflight') }),
      polls: [jsonResponse(200, { roll: drainingState(3, 700_000, 'restart') })],
    });
    expect(await runServiceCli(['restart', '--detach'], detached.deps)).toBe(0);
    expect(drainLines(detached.stdout)).toEqual(['roll roll-cli-1: drain: 3 still running, 11:40 left']);
    expect(detached.stdout.join('\n')).not.toContain('--now');

    for (const out of [draining.stdout, steady.stdout, edges.stdout, json.stdout, detached.stdout]) {
      expect(out.every((line) => !line.includes('\n'))).toBe(true);
    }
  });

  it('gru restart refuses, non-zero, while another roll is in progress — it never attaches to it', async () => {
    const h = await harness({ post: jsonResponse(409, { error: 'roll_in_progress', roll: rollState('drain') }) });
    expect(await runServiceCli(['restart'], h.deps)).toBe(1);
    expect(h.stderr.join('\n')).toContain('a roll is already in progress (update, drain)');
    expect(h.requests.filter((url) => url.endsWith('/api/roll'))).toHaveLength(1);
  });

  it('exits 0 only after /health reports the target build sha', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [
        jsonResponse(200, { roll: rollState('drain') }),
        jsonResponse(200, { roll: rollState('swap') }),
        jsonResponse(200, { roll: rollState('done') }),
      ],
      health: jsonResponse(200, { build: { rev: 'b'.repeat(40) } }),
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(0);
    expect(h.stdout.join('\n')).toContain(`rolled ${'a'.repeat(40)} → ${'b'.repeat(40)} (verified on /health)`);
    expect(h.stderr).toEqual([]);
    // An update roll's body is unchanged: no mode.
    expect(h.bodies).toEqual([{ requested_by: 'gru-service-cli' }]);
  });

  it('--no-wait returns right after the 202 acceptance', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
    });
    const code = await runServiceCli(['roll', '--no-wait'], h.deps);
    expect(code).toBe(0);
    expect(h.requests).toHaveLength(1);
  });

  it('attaches to a roll already in progress (409) and still verifies it', async () => {
    const h = await harness({
      post: jsonResponse(409, { error: 'roll_in_progress', roll: rollState('drain') }),
      polls: [jsonResponse(200, { roll: rollState('done') })],
      health: jsonResponse(200, { build: { rev: 'b'.repeat(40) } }),
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(0);
    expect(h.stdout.join('\n')).toContain('attaching');
  });

  it('a failed roll record exits 1 with the recorded detail', async () => {
    const failed = { ...rollState('failed'), error: { phase: 'preflight' as const, detail: 'npm ci failed' } };
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: failed })],
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(1);
    expect(h.stdout.join('\n')).toContain('npm ci failed');
  });

  it('an unreachable service refuses instead of pretending', async () => {
    const h = await harness({ post: 'unreachable' });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(1);
    expect(h.stderr.join('\n')).toContain('service unreachable');
    // An edited [server]/[auth] is one reason it cannot be reached.
    expect(h.stderr.join('\n')).toContain('apply the edit with gru restart --now, from a terminal outside the service');
  });

  it('--detach (#463) follows through preflight, then returns once the roll drains; a refused preflight still fails', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: rollState('preflight') }), jsonResponse(200, { roll: rollState('drain') })],
    });
    expect(await runServiceCli(['roll', '--detach'], h.deps)).toBe(0);
    expect(h.stdout.join('\n')).toContain('roll roll-cli-1 passed preflight; the service relaunches once its drain settles, unless the roll fails later');
    expect(h.requests.some((url) => url.endsWith('/health'))).toBe(false);
    const failed = { ...rollState('failed'), error: { phase: 'preflight' as const, detail: 'refusing to roll a dirty deploy clone' } };
    const refused = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: failed })],
    });
    expect(await runServiceCli(['restart', '--detach'], refused.deps)).toBe(1);
    expect(refused.stdout.join('\n')).toContain('refusing to roll a dirty deploy clone');
    expect(parseServiceArgs(['roll', '--detach', '--no-wait']).ok).toBe(false);
  });

  it('--detach answers only for its own roll, says so on a deadline, and emits a detached JSON event', async () => {
    const replaced = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: { ...rollState('drain'), rollId: 'someone-elses-roll' } })],
    });
    expect(await runServiceCli(['roll', '--detach'], replaced.deps)).toBe(1);
    expect(replaced.stderr.join('\n')).toContain('roll roll-cli-1 was replaced by roll someone-elses-roll before it passed preflight');
    const slow = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: rollState('preflight') })],
    });
    expect(await runServiceCli(['roll', '--detach', '--timeout-ms', '5000'], slow.deps)).toBe(1);
    expect(slow.stderr.join('\n')).toContain('is still in preflight after 5000 ms; it continues on the service');
    expect(slow.stderr.join('\n')).not.toContain('bail:');
    const json = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: rollState('drain') })],
    });
    expect(await runServiceCli(['roll', '--detach', '--json'], json.deps)).toBe(0);
    expect(JSON.parse(json.stdout.at(-1)!)).toMatchObject({ event: 'detached', roll: { phase: 'drain', rollId: 'roll-cli-1' } });
  });

  it('a done record whose /health sha never matches times out non-zero with the bail hint', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: rollState('done') })],
      health: jsonResponse(200, { build: { rev: 'c'.repeat(40) } }),
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(1);
    expect(h.stderr.join('\n')).toContain('does not report the target build');
    expect(h.stderr.join('\n')).toContain('bail:');
    expect(h.stderr.join('\n')).toContain('gru restart --now; or launchctl kickstart -k');
    expect(h.stderr.join('\n')).toContain('systemctl --user restart gru-command on Linux');
    // Main moves back (a detached HEAD fails every later update), and a
    // migrated ledger is refused by the restored build until its copy is back.
    expect(h.stderr.join('\n')).toContain(`git switch main && git reset --hard ${'a'.repeat(40)}`);
    expect(h.stderr.join('\n')).toContain('put back the copy it took first (<data_dir>/ledger/ledger.db.before-migration-*');
  });

  it('REFUSES a foreign listener answering /health even when the build sha matches (pid evidence, not a 200)', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: doneStateWithPid(42_424) })],
      health: jsonResponse(200, { build: { rev: 'b'.repeat(40) } }),
      listeners: [{ pid: 999, command: 'node /fixture/worktree/dist/main.js' }],
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(1);
    expect(h.stdout.join('\n')).not.toContain('verified on /health');
    expect(h.stderr.join('\n')).toContain('is pid 999');
    expect(h.stderr.join('\n')).toContain('foreign listener answered');
    expect(h.stderr.join('\n')).toContain('Action required');
  });

  it('verifies when the port listener IS the adopted process', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: [jsonResponse(200, { roll: doneStateWithPid(42_424) })],
      health: jsonResponse(200, { build: { rev: 'b'.repeat(40) } }),
      listeners: [{ pid: 42_424, command: 'node dist/main.js' }],
    });
    const code = await runServiceCli(['roll'], h.deps);
    expect(code).toBe(0);
    expect(h.stdout.join('\n')).toContain(`rolled ${'a'.repeat(40)} → ${'b'.repeat(40)} (verified on /health)`);
    expect(h.stderr).toEqual([]);
  });

  it('a swap that never returns times out with the last phase named', async () => {
    const h = await harness({
      post: jsonResponse(202, { status: 'accepted', roll: rollState('preflight') }),
      polls: ['unreachable'],
    });
    const code = await runServiceCli(['roll', '--timeout-ms', '10000'], h.deps);
    expect(code).toBe(1);
    expect(h.stderr.join('\n')).toContain('did not complete within 10000 ms');
  });
});

describe('gru version — the installed build identity, offline', () => {
  const INFO: VersionInfo = {
    service: 'gru-command',
    version: '1.0.1',
    rev: 'dd052df2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    committedAt: '2026-10-18T08:12:00+01:00',
    builtAt: '2026-10-18T07:13:00.000Z',
  };

  it('prints one human line with the version and the short build SHA', () => {
    expect(formatVersion(INFO, false)).toBe('gru-command 1.0.1 · build dd052df (2026-10-18T08:12:00+01:00)');
  });

  it('falls back to the build time when the commit time is unknown', () => {
    expect(formatVersion({ ...INFO, committedAt: null }, false)).toBe(
      'gru-command 1.0.1 · build dd052df (2026-10-18T07:13:00.000Z)',
    );
  });

  it('prints one JSON object with the full SHA for scripts', () => {
    expect(JSON.parse(formatVersion(INFO, true))).toEqual(INFO);
  });

  it('renders a missing build stamp as unknown, never as a guessed SHA', () => {
    const unknown = formatVersion({ ...INFO, rev: null, committedAt: null, builtAt: null }, false);
    expect(unknown).toBe('gru-command 1.0.1 · build unknown');
  });

  it('runVersionCli is strict: plain/--json work, anything else exits 2, --help exits 0', () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const deps = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line), build: () => ({
      version: INFO.version,
      rev: INFO.rev,
      committedAt: INFO.committedAt,
      builtAt: INFO.builtAt,
    }) };

    expect(runVersionCli([], deps)).toBe(0);
    expect(stdout.join('\n')).toContain('gru-command 1.0.1 · build dd052df');
    expect(stderr).toEqual([]);

    stdout.length = 0;
    expect(runVersionCli(['--json'], deps)).toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toEqual(INFO);
    expect(stderr).toEqual([]);

    stdout.length = 0;
    expect(runVersionCli(['--shout'], deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join('\n')).toContain('unknown argument: --shout');

    stderr.length = 0;
    expect(runVersionCli(['--help'], deps)).toBe(0);
    expect(stderr.join('\n')).toContain('usage: gru version');
  });

  it('reports the version stamped at build time, not a newer checkout package', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const deps = {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
      build: () => ({ version: '1.0.1', rev: INFO.rev, committedAt: INFO.committedAt, builtAt: INFO.builtAt }),
    };
    // The checkout is VERSION (1.0.2); the build shipped 1.0.1.
    await expect(runServiceCli(['version', '--json'], deps)).resolves.toBe(0);
    expect(JSON.parse(stdout.join('\n'))).toMatchObject({ version: '1.0.1', rev: INFO.rev });
    expect(stderr).toEqual([]);
  });

  it('falls back to the checkout version for a pre-stamp build', async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    await runServiceCli(['version', '--json'], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      build: () => ({ version: null, rev: INFO.rev, committedAt: INFO.committedAt, builtAt: INFO.builtAt }),
    });
    expect(JSON.parse(stdout.join('\n')).version).toBe(VERSION);
    expect(stderr).toEqual([]);
  });

  it('routes version/--version/-v before config/network, and they never dial', async () => {
    for (const argv of [['version'], ['--version'], ['-v']] as const) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runServiceCli([...argv], {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
        build: () => ({ version: INFO.version, rev: INFO.rev, committedAt: INFO.committedAt, builtAt: INFO.builtAt }),
        loadConfig: () => { throw new Error('version must not read config'); },
        fetchFn: () => { throw new Error('version must not dial'); },
      });
      expect(code, argv.join(' ')).toBe(0);
      expect(stderr).toEqual([]);
      expect(stdout.join('\n')).toContain('gru-command 1.0.1');
    }
  });
});
