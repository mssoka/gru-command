import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  LOW_BATTERY_PERCENT,
  parseLaunchdSpawnType,
  parseLaunchdUnitPath,
  parsePmsetBatt,
  readLinuxPowerSupply,
  readPowerState,
  readServiceClass,
  stallCauseSentences,
  stallContextFields,
  type ServiceClass,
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

const LAUNCHCTL_PRINT = (spawnType: string): string =>
  'gui/501/com.gru-command.service = {\n' +
  '\tactive count = 1\n' +
  '\tpath = /Library/LaunchAgents/com.gru-command.service.plist\n' +
  '\ttype = LaunchAgent\n' +
  '\tstate = running\n' +
  `\tspawn type = ${spawnType} (3)\n` +
  '\tjetsam priority = 40\n' +
  '}\n';

const OWNED_UNIT = '<dict>\n  <key>Label</key>\n  <string>com.gru-command.service</string>\n  <key>GruCommandManagedBy</key>\n  <string>gru-command-install-v2</string>\n</dict>\n';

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
    expect(parsePmsetBatt("Now drawing from 'UPS Power'\n")).toEqual({ source: 'other', percent: null, charging: null });
    expect(parsePmsetBatt('pmset: unknown option\n')).toBeNull();
    // The reading's record fields carry no id, name or path.
    const fields = stallContextFields({ state: parsePmsetBatt(ON_BATTERY)!, note: null }, null);
    expect(fields).toEqual({ power: { source: 'battery', percent: 4, charging: false }, service_class: null });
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
    expect(await readPowerState({ platform: 'darwin', run: async () => 'garbage' }))
      .toEqual({ state: null, note: 'pmset -g batt did not name a power source' });
  });
});

describe('the launchd class the service runs in', () => {
  it('reads launchd\'s spawn type and whether the installer made the unit', async () => {
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('daemon'))).toEqual({ processType: 'standard', spawnType: 'daemon' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('interactive'))).toEqual({ processType: 'interactive', spawnType: 'interactive' });
    expect(parseLaunchdSpawnType(LAUNCHCTL_PRINT('background'))).toEqual({ processType: 'background', spawnType: 'background' });
    expect(parseLaunchdSpawnType('no such service\n')).toBeNull();
    expect(parseLaunchdUnitPath(LAUNCHCTL_PRINT('daemon'))).toBe('/Library/LaunchAgents/com.gru-command.service.plist');

    const asked: string[] = [];
    const base = {
      platform: 'darwin' as const,
      env: { XPC_SERVICE_NAME: 'com.gru-command.service' },
      uid: 501,
      parentPid: 1,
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
    expect(await readServiceClass({ ...base, run: async () => LAUNCHCTL_PRINT('daemon'), readUnit: async () => '<dict></dict>' }))
      .toEqual({ processType: 'standard', spawnType: 'daemon', installedByGru: false });

    // Not started by launchd: a terminal, a test runner, or not macOS.
    const never = async (): Promise<string> => {
      throw new Error('launchctl must not be asked');
    };
    expect(await readServiceClass({ ...base, parentPid: 4242, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, env: { XPC_SERVICE_NAME: '0' }, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, env: {}, run: never })).toBeNull();
    expect(await readServiceClass({ ...base, platform: 'linux', run: never })).toBeNull();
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
