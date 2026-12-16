import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  KILL_GRACE_MS,
  LOW_BATTERY_PERCENT,
  POWER_READ_TIMEOUT_MS,
  parseLaunchdSpawnType,
  parseLaunchdUnitPath,
  parsePmsetBatt,
  readLinuxPowerSupply,
  readPowerState,
  readServiceClass,
  runCommand,
  stallCauseSentences,
  stallContextFields,
  startStallContext,
  unitOwnedByInstaller,
  type ServiceClass,
  type ServiceClassReadOptions,
} from '../src/supervision/stall-context.js';

/**
 * #705: a stall record names the power the machine ran on and the launchd
 * class the service runs in, and the owner's stall notice names the battery
 * only when the record shows it at 10% or below.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

const ON_BATTERY = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234567)\t4%; discharging; 0:09 remaining present: true\n";
const CHARGING = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t37%; charging; 1:12 remaining present: true\n";
const DESKTOP = "Now drawing from 'AC Power'\n";

const HOME = '/srv/owner';
const UNIT_PATH = `${HOME}/Library/LaunchAgents/com.gru-command.service.plist`;
const PROGRAM = '/srv/owner/gru-command/dist/main.js';
const INSTANCE = '/srv/owner/.gru-command';

const LAUNCHCTL_PRINT = (spawnType: string): string =>
  'gui/501/com.gru-command.service = {\n' +
  '\tactive count = 1\n' +
  `\tpath = ${UNIT_PATH}\n` +
  '\ttype = LaunchAgent\n' +
  '\tstate = running\n' +
  `\tspawn type = ${spawnType} (3)\n` +
  '\tjetsam priority = 40\n' +
  '}\n';

/** The unit as `plutil -convert json` prints what install.sh writes. */
const OWNED_UNIT = {
  Label: 'com.gru-command.service',
  GruCommandManagedBy: 'gru-command-install-v2',
  ProgramArguments: ['/opt/node/bin/node', PROGRAM],
  EnvironmentVariables: { GRU_COMMAND_HOME: INSTANCE, PATH: '/usr/bin:/bin' },
  ProcessType: 'Standard',
} as const;

function powerSupplyDir(entries: Record<string, Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'gc-power-supply-'));
  cleanupDirs.push(root);
  for (const [name, files] of Object.entries(entries)) {
    mkdirSync(join(root, name));
    for (const [file, value] of Object.entries(files)) writeFileSync(join(root, name, file), `${value}\n`);
  }
  return root;
}

describe('the power the machine ran on', () => {
  it('reads pmset -g batt: the source, the percent and whether it charges, never the battery id', () => {
    expect(parsePmsetBatt(ON_BATTERY)).toEqual({ source: 'battery', percent: 4, charging: false });
    expect(parsePmsetBatt(CHARGING)).toEqual({ source: 'ac', percent: 37, charging: true });
    expect(parsePmsetBatt(DESKTOP)).toEqual({ source: 'ac', percent: null, charging: null });
    expect(parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n"))
      .toEqual({ source: 'ac', percent: 100, charging: false });
    expect(parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1234567)\t99%; finishing charge; 0:05 remaining present: true\n"))
      .toEqual({ source: 'ac', percent: 99, charging: true });
    expect(parsePmsetBatt("Now drawing from 'UPS Power'\n")).toEqual({ source: 'other', percent: null, charging: null });
    expect(parsePmsetBatt('pmset: unknown option\n')).toBeNull();
    // The reading's record fields carry no id, name or path.
    const fields = stallContextFields({ state: parsePmsetBatt(ON_BATTERY)!, note: null }, 1_317.6, null);
    expect(fields).toEqual({ power: { source: 'battery', percent: 4, charging: false }, power_read_ms: 1_318, service_class: null });
    expect(JSON.stringify(fields)).not.toContain('1234567');
  });

  it('reads the Linux power-supply folder, and a machine that reports none is not an error', async () => {
    const laptop = powerSupplyDir({
      AC: { type: 'Mains', online: '0' },
      BAT0: { type: 'Battery', capacity: '7', status: 'Discharging' },
    });
    expect(await readLinuxPowerSupply(laptop)).toEqual({ source: 'battery', percent: 7, charging: false });
    const plugged = powerSupplyDir({
      AC: { type: 'Mains', online: '1' },
      BAT0: { type: 'Battery', capacity: '64', status: 'Charging' },
    });
    expect(await readLinuxPowerSupply(plugged)).toEqual({ source: 'ac', percent: 64, charging: true });
    expect(await readLinuxPowerSupply(powerSupplyDir({}))).toBeNull();
    expect(await readLinuxPowerSupply(join(powerSupplyDir({}), 'absent'))).toBeNull();

    // A desktop with a wireless mouse: the mouse's battery is not the
    // computer's, so its 5% is never "on battery at 5%".
    expect(await readLinuxPowerSupply(powerSupplyDir({
      hidpp_battery_0: { type: 'Battery', scope: 'Device', capacity: '5', status: 'Discharging' },
    }))).toBeNull();
    expect(await readLinuxPowerSupply(powerSupplyDir({
      AC: { type: 'Mains', online: '1' },
      hidpp_battery_0: { type: 'Battery', scope: 'Device', capacity: '5', status: 'Discharging' },
    }))).toEqual({ source: 'ac', percent: null, charging: null });
    // A battery-only machine, discharging.
    expect(await readLinuxPowerSupply(powerSupplyDir({
      BAT1: { type: 'Battery', capacity: '40', status: 'Discharging' },
    }))).toEqual({ source: 'battery', percent: 40, charging: false });
    // A USB-C port counts as mains: unplugged, the battery is the source even
    // when it does not say it discharges.
    expect(await readLinuxPowerSupply(powerSupplyDir({
      BAT0: { type: 'Battery', capacity: '55', status: 'Not charging' },
      ucsi_source_psy_0: { type: 'USB', online: '0' },
    }))).toEqual({ source: 'battery', percent: 55, charging: false });
    // One supply online is enough: an idle port after it does not undo it.
    expect(await readLinuxPowerSupply(powerSupplyDir({
      AC: { type: 'Mains', online: '1' },
      BAT0: { type: 'Battery', capacity: '80', status: 'Charging' },
      ucsi_source_psy_1: { type: 'USB', online: '0' },
    }))).toEqual({ source: 'ac', percent: 80, charging: true });
    // A battery that reports no capacity (only charge_now/charge_full), or an
    // empty one: the percent is not known, never 0.
    expect(await readLinuxPowerSupply(powerSupplyDir({
      BAT0: { type: 'Battery', status: 'Discharging', charge_now: '1200000', charge_full: '5000000' },
    }))).toEqual({ source: 'battery', percent: null, charging: false });
    expect(await readLinuxPowerSupply(powerSupplyDir({
      BAT0: { type: 'Battery', capacity: '', status: 'Discharging' },
    }))).toEqual({ source: 'battery', percent: null, charging: false });

    expect(await readPowerState({ platform: 'linux', sysRoot: laptop })).toEqual({
      state: { source: 'battery', percent: 7, charging: false },
      note: null,
    });
    expect(await readPowerState({ platform: 'linux', sysRoot: powerSupplyDir({}) })).toEqual({
      state: null,
      note: 'no battery or power supply is reported',
    });
    expect(await readPowerState({ platform: 'win32' })).toEqual({ state: null, note: 'power is not read on win32' });
  });

  it('a power read is bounded and never throws: a hung or failing pmset is the reading\'s note', async () => {
    const asked: string[] = [];
    const answered = await readPowerState({
      platform: 'darwin',
      run: async (file, args) => {
        asked.push([file, ...args].join(' '));
        return ON_BATTERY;
      },
    });
    expect(asked).toEqual(['pmset -g batt']);
    expect(answered).toEqual({ state: { source: 'battery', percent: 4, charging: false }, note: null });

    const startedAt = Date.now();
    const hung = await readPowerState({ platform: 'darwin', timeoutMs: 50, run: () => new Promise<string>(() => {}) });
    expect(hung).toEqual({ state: null, note: 'power could not be read: pmset -g batt took longer than 50 ms' });
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    const failed = await readPowerState({
      platform: 'darwin',
      run: async () => {
        throw Object.assign(new Error('spawn pmset ENOENT /usr/bin/pmset'), { code: 'ENOENT' });
      },
    });
    expect(failed).toEqual({ state: null, note: 'power could not be read: ENOENT' });
    // An error without a code keeps its first line, with any path taken out.
    const withPath = await readPowerState({
      platform: 'darwin',
      run: async () => {
        throw new Error('pmset at /usr/bin/pmset failed\nsecond line /private/var/x');
      },
    });
    expect(withPath).toEqual({ state: null, note: 'power could not be read: pmset at … failed' });
    expect(await readPowerState({ platform: 'darwin', run: async () => 'garbage' }))
      .toEqual({ state: null, note: 'pmset -g batt did not name a power source' });

    // pmset took up to 2.3 s near an empty battery: the bound leaves room
    // for that, and the supervisor waits past it for the reading.
    expect(POWER_READ_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    const source = startStallContext({ log: () => {}, serviceClass: { platform: 'linux' } });
    expect(source.waitMs).toBeGreaterThan(POWER_READ_TIMEOUT_MS + KILL_GRACE_MS);
  });

  it('a command that ignores SIGTERM past the bound is ended, never left running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc-stubborn-'));
    cleanupDirs.push(dir);
    const pidFile = join(dir, 'pid');
    const stubborn = [
      "process.on('SIGTERM', () => {});",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'setInterval(() => {}, 1_000);',
    ].join('\n');
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let pid: number | null = null;
    try {
      const read = runCommand(process.execPath, ['-e', stubborn], 1_500);
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
      pid = Number(readFileSync(pidFile, 'utf8'));
      await expect(read).rejects.toThrow(`took longer than 1500 ms`);
      // SIGTERM was ignored; SIGKILL follows within the grace.
      await vi.waitFor(() => expect(alive(pid!)).toBe(false), { timeout: KILL_GRACE_MS + 5_000 });
    } finally {
      if (pid !== null && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});

describe('the launchd class the service runs in', () => {
  it('reads launchd\'s spawn type and whether the installer made the unit', async () => {
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('daemon'))).toEqual({ processType: 'standard', spawnType: 'daemon' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('interactive'))).toEqual({ processType: 'interactive', spawnType: 'interactive' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('background'))).toEqual({ processType: 'background', spawnType: 'background' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('adaptive'))).toEqual({ processType: 'adaptive', spawnType: 'adaptive' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('something-new'))).toEqual({ processType: 'unknown', spawnType: 'something-new' });
    expect(parseLaunchdSpawnType('no such service\n')).toBeNull();
    expect(parseLaunchdUnitPath(LAUNCHCTL_PRINT('daemon'))).toBe(UNIT_PATH);

    const asked: string[] = [];
    const base = {
      platform: 'darwin' as const,
      env: { XPC_SERVICE_NAME: 'com.gru-command.service', GRU_COMMAND_HOME: INSTANCE },
      uid: 501,
      parentPid: 1,
      home: HOME,
      program: PROGRAM,
    };
    const owned = await readServiceClass({
      ...base,
      run: async (file, args) => {
        asked.push([file, ...args].join(' '));
        return LAUNCHCTL_PRINT('daemon');
      },
      readUnit: async () => OWNED_UNIT,
    });
    expect(asked).toEqual(['launchctl print gui/501/com.gru-command.service']);
    expect(owned).toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: true });
    // A unit without the installer's marker: `gru update` would refuse it.
    expect(await readServiceClass({ ...base, run: async () => LAUNCHCTL_PRINT('daemon'), readUnit: async () => ({}) }))
      .toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: false });
    // A unit that cannot be read, or no unit path from launchd: not proven
    // the installer's, so never asked for `gru update`.
    expect(await readServiceClass({
      ...base,
      run: async () => LAUNCHCTL_PRINT('daemon'),
      readUnit: async () => {
        throw new Error('EACCES');
      },
    })).toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: false });
    let unitRead = false;
    expect(await readServiceClass({
      ...base,
      run: async () => LAUNCHCTL_PRINT('daemon').replace(/^\tpath = .*\n/mu, ''),
      readUnit: async () => {
        unitRead = true;
        return OWNED_UNIT;
      },
    })).toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: false });
    expect(unitRead).toBe(false);

    // Not started by launchd: a terminal, a test runner, or not macOS.
    const never = async (): Promise<string> => {
      throw new Error('launchctl must not be asked');
    };
    expect(await readServiceClass({ ...base, parentPid: 4242, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, env: { XPC_SERVICE_NAME: '0' }, run: never })).toBeNull();
    // An app launchd started (its parent is launchd too) is not a job of ours.
    expect(await readServiceClass({ ...base, env: { XPC_SERVICE_NAME: 'application.com.apple.Terminal.1234.5678' }, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, env: {}, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, platform: 'linux', run: never })).toBeNull();
  });
});

describe('the source the supervisor is given', () => {
  const darwinService = (spawnType: string): ServiceClassReadOptions => ({
    platform: 'darwin',
    env: { XPC_SERVICE_NAME: 'com.gru-command.service', GRU_COMMAND_HOME: INSTANCE },
    uid: 501,
    parentPid: 1,
    home: HOME,
    program: PROGRAM,
    run: async () => LAUNCHCTL_PRINT(spawnType),
    readUnit: async () => OWNED_UNIT,
  });

  it('logs the class once at boot, warns while macOS throttles it, and answers it once read; main.ts wires it (#705)', async () => {
    const lines: { readonly level: string; readonly msg: string; readonly fields: Record<string, unknown> | undefined }[] = [];
    const log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>): void => {
      lines.push({ level, msg, fields });
    };

    const standard = startStallContext({ log, serviceClass: darwinService('daemon'), power: { platform: 'darwin', run: async () => ON_BATTERY } });
    expect(standard.platform).toBe('darwin');
    expect(standard.serviceClass()).toBeNull();
    await vi.waitFor(() => expect(standard.serviceClass()).not.toBeNull());
    expect(standard.serviceClass()).toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: true });
    expect(lines).toEqual([{
      level: 'warn',
      msg: 'service process class',
      fields: { process_type: 'standard', launchd_spawn_type: 'daemon', throttled_by_macos: true, installed_by_gru: true },
    }]);
    expect(await standard.power()).toEqual({ state: { source: 'battery', percent: 4, charging: false }, note: null });

    lines.length = 0;
    const interactive = startStallContext({ log, serviceClass: darwinService('interactive') });
    await vi.waitFor(() => expect(interactive.serviceClass()).not.toBeNull());
    expect(lines).toEqual([{
      level: 'info',
      msg: 'service process class',
      fields: { process_type: 'interactive', launchd_spawn_type: 'interactive', throttled_by_macos: false, installed_by_gru: true },
    }]);

    // A class that cannot be read is one warning, and stays unknown.
    lines.length = 0;
    const unread = startStallContext({
      log,
      serviceClass: {
        ...darwinService('daemon'),
        run: async () => {
          throw Object.assign(new Error('spawn launchctl ENOENT'), { code: 'ENOENT' });
        },
      },
    });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toEqual({ level: 'warn', msg: 'service process class could not be read', fields: { error: 'ENOENT' } });
    expect(unread.serviceClass()).toBeNull();

    // The service builds this source beside the watchdog whenever
    // supervision is on (the repo's assembly-alarm pattern).
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(
      /new Supervisor\(\{[\s\S]*?\.\.\.\(config\.supervision\.enabled\s*\?\s*\{\s*stallEvidence: startLoopStallWatchdog\(\{ log: \(level, msg, fields\) => logger\.log\(level, msg, fields\) \}\),\s*stallContext: startStallContext\(\{ log: \(level, msg, fields\) => logger\.log\(level, msg, fields\) \}\),\s*\}/u,
    );
  });
});

describe('whether `gru update` would rewrite the unit', () => {
  it('follows the updater\'s own ownership rule: place, marker, program and instance', () => {
    const facts = { unitPath: UNIT_PATH, label: 'com.gru-command.service', home: HOME, program: PROGRAM, instance: INSTANCE };
    expect(unitOwnedByInstaller(OWNED_UNIT, facts)).toBe(true);
    // The instance defaults as install.sh's does.
    expect(unitOwnedByInstaller(OWNED_UNIT, { ...facts, instance: undefined })).toBe(true);
    const refused: readonly [string, unknown, typeof facts][] = [
      ['loaded from elsewhere', OWNED_UNIT, { ...facts, unitPath: '/Library/LaunchAgents/com.gru-command.service.plist' }],
      ['another label', OWNED_UNIT, { ...facts, label: 'com.example.other' }],
      ['no marker', { ...OWNED_UNIT, GruCommandManagedBy: undefined }, facts],
      ['an older marker', { ...OWNED_UNIT, GruCommandManagedBy: 'gru-command-install-v1' }, facts],
      ['a wrapper in front of node', { ...OWNED_UNIT, ProgramArguments: ['/bin/sh', '-c', `node ${PROGRAM}`] }, facts],
      ['not node', { ...OWNED_UNIT, ProgramArguments: ['/opt/bun/bin/bun', PROGRAM] }, facts],
      ['another install', { ...OWNED_UNIT, ProgramArguments: ['/opt/node/bin/node', '/srv/other/dist/main.js'] }, facts],
      ['another instance', { ...OWNED_UNIT, EnvironmentVariables: { GRU_COMMAND_HOME: '/srv/owner/.other' } }, facts],
      ['no instance', { ...OWNED_UNIT, EnvironmentVariables: {} }, facts],
      ['not a unit', null, facts],
    ];
    for (const [why, unit, given] of refused) expect(unitOwnedByInstaller(unit, given), why).toBe(false);
  });
});

describe('what a stall notice says caused it', () => {
  it('names the battery only on battery power at 10% or below; otherwise the cause is not known', () => {
    const battery = (percent: number) => ({ source: 'battery' as const, percent, charging: false });
    expect(LOW_BATTERY_PERCENT).toBe(10);
    expect(stallCauseSentences({ power: battery(4), serviceClass: null, platform: 'darwin' })).toBe(
      'The Mac was on battery at 4%. Stalls like this one come when the battery is nearly empty: plug in the charger.',
    );
    expect(stallCauseSentences({ power: battery(10), serviceClass: null, platform: 'linux' })).toBe(
      'The computer was on battery at 10%. Stalls like this one come when the battery is nearly empty: plug in the charger.',
    );
    for (const power of [
      battery(11),
      { source: 'ac' as const, percent: 3, charging: true },
      { source: 'battery' as const, percent: null, charging: null },
      null,
    ]) {
      expect(stallCauseSentences({ power, serviceClass: null, platform: 'darwin' })).toBe('What caused it is not known.');
    }
  });

  it('asks for `gru update` only where it moves the unit out of Standard: the installer made it, on macOS', () => {
    const cases: readonly [ServiceClass | null, NodeJS.Platform, boolean][] = [
      [{ processType: 'standard', spawnType: 'daemon', installedByGru: true }, 'darwin', true],
      [{ processType: 'standard', spawnType: 'daemon', installedByGru: false }, 'darwin', false],
      [{ processType: 'interactive', spawnType: 'interactive', installedByGru: true }, 'darwin', false],
      [{ processType: 'standard', spawnType: 'daemon', installedByGru: true }, 'linux', false],
      [null, 'darwin', false],
    ];
    for (const [serviceClass, platform, asks] of cases) {
      const text = stallCauseSentences({ power: null, serviceClass, platform });
      expect(text.startsWith('What caused it is not known.')).toBe(true);
      expect(text.endsWith(' Run `gru update` in a terminal once, so macOS stops slowing the service.')).toBe(asks);
    }
  });
});
