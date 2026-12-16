import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * What the machine was doing around an event-loop stall (#705): the power
 * the computer ran on, and the class launchd runs the service in.
 *
 * Since the Mac's power log has been kept, 22 of the 23 stalls of 30 s or
 * more that were not a sleep came while the battery was at 10% or below,
 * and launchd's `Standard` class kept the service at utility priority
 * (docs/EVENT-LOOP-STALLS.md). This module reads both so a stall record
 * names them, and so the owner's stall notice can say so in plain words.
 *
 * Nothing here runs during a stall or on the loop's busy path: the power is
 * read once per recorded stall, after it ended, off the loop and bounded
 * (`pmset` took 0.5–2.3 s near an empty battery, against 14 ms at 84%);
 * the launchd class is read once at boot. Nothing read names the machine, a person or a
 * path: a reading carries the power source, the percent and whether it
 * charges, and the class.
 */

/** Where the computer's power came from when it was read. */
export interface PowerState {
  readonly source: 'battery' | 'ac' | 'other';
  /** Battery charge, 0–100; null when the computer reports no battery. */
  readonly percent: number | null;
  /** null when the computer reports no battery. */
  readonly charging: boolean | null;
}

export type PowerReading =
  | { readonly state: PowerState; readonly note: null }
  | { readonly state: null; readonly note: string };

/** The launchd class the service runs in (macOS). */
export interface ServiceClass {
  /** The `ProcessType` the class amounts to. `standard` is launchd's
   * `Standard`, the same as no `ProcessType`: macOS throttles it. */
  readonly processType: 'interactive' | 'standard' | 'background' | 'adaptive' | 'unknown';
  /** launchd's own word for it (`interactive`, `daemon`, …). */
  readonly spawnType: string;
  /** The unit passes the updater's own ownership rule (install.sh
   * `service_ownership`), so `gru update` run in a terminal rewrites and
   * reloads it. */
  readonly installedByGru: boolean;
}

/** At or below this battery charge, a stall notice names the battery. */
export const LOW_BATTERY_PERCENT = 10;
/** Bound on one read. The read is off the loop, so the bound only delays
 * the stall's record and notice; near an empty battery `pmset` is slow. */
export const POWER_READ_TIMEOUT_MS = 30_000;
/** After the bound, a command that ignored SIGTERM gets SIGKILL this much later. */
export const KILL_GRACE_MS = 1_000;
/** The unit's name and the installer's marker, as install.sh writes them. */
const SERVICE_LABEL = 'com.gru-command.service';
const INSTALL_MARKER = 'gru-command-install-v2';

// ------------------------------------------------------------------
// Pure parsers
// ------------------------------------------------------------------

/**
 * `pmset -g batt`. The first line names the source (`Now drawing from
 * 'Battery Power'`); a laptop adds one line per battery
 * (` -InternalBattery-0 (id=…)\t95%; discharging; 1:35 remaining …`). The
 * battery's id is never kept. Null when the text is not that shape.
 */
export function parsePmsetBatt(text: string): PowerState | null {
  const drawing = /Now drawing from '([^']+)'/u.exec(text);
  if (drawing === null) return null;
  const from = drawing[1]!;
  const source: PowerState['source'] = from === 'Battery Power' ? 'battery' : from === 'AC Power' ? 'ac' : 'other';
  const battery = /InternalBattery[^\t\n]*\t\s*(\d{1,3})%;\s*([^;\n]+)/u.exec(text);
  if (battery === null) return { source, percent: null, charging: null };
  const percent = Math.min(100, Number(battery[1]));
  const state = battery[2]!.trim().toLowerCase();
  return { source, percent, charging: state === 'charging' || state === 'finishing charge' };
}

/** launchd's `spawn type = daemon (3)` from `launchctl print`. */
export function parseLaunchdSpawnType(text: string): Pick<ServiceClass, 'processType' | 'spawnType'> | null {
  const match = /^\s*spawn type = ([a-z_-]+)/mu.exec(text);
  if (match === null) return null;
  const spawnType = match[1]!;
  const processType: ServiceClass['processType'] =
    spawnType === 'interactive' ? 'interactive'
      : spawnType === 'daemon' ? 'standard'
        : spawnType === 'background' ? 'background'
          : spawnType === 'adaptive' ? 'adaptive'
            : 'unknown';
  return { processType, spawnType };
}

/** The unit file launchd loaded (`path = …` in `launchctl print`). */
export function parseLaunchdUnitPath(text: string): string | null {
  const match = /^\s*path = (\/[^\n]+\.plist)\s*$/mu.exec(text);
  return match === null ? null : match[1]!;
}

const percentText = (percent: number): string => `${Math.round(percent)}%`;

/**
 * The sentences a stall notice adds to say what caused it. The battery is
 * named only when the record shows battery power at {@link LOW_BATTERY_PERCENT}
 * or below; in every other case the cause is not known. A unit launchd
 * still runs as `Standard`, when the installer made it, adds how to leave
 * that class.
 */
export function stallCauseSentences(input: {
  readonly power: PowerState | null;
  readonly serviceClass: ServiceClass | null;
  readonly platform: NodeJS.Platform;
}): string {
  const { power, serviceClass, platform } = input;
  const computer = platform === 'darwin' ? 'The Mac' : 'The computer';
  const cause =
    power !== null && power.source === 'battery' && power.percent !== null && power.percent <= LOW_BATTERY_PERCENT
      ? `${computer} was on battery at ${percentText(power.percent)}. Stalls like this one come when the battery is nearly empty: plug in the charger.`
      : 'What caused it is not known.';
  const update =
    platform === 'darwin' && serviceClass !== null && serviceClass.processType === 'standard' && serviceClass.installedByGru
      ? ' Run `gru update` in a terminal once, so macOS stops slowing the service.'
      : '';
  return `${cause}${update}`;
}

// ------------------------------------------------------------------
// Readers (never throw; bounded)
// ------------------------------------------------------------------

export type CommandRunner = (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;

/** Run a command for its output. At `timeoutMs` it is given up: the
 * command gets SIGTERM, and SIGKILL {@link KILL_GRACE_MS} later if it is
 * still running, so no reader is left behind. */
export const runCommand: CommandRunner = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    let settled = false;
    const child = execFile(
      file,
      [...args],
      { encoding: 'utf8', maxBuffer: 256 * 1024, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } },
      (error, stdout) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        if (error !== null) reject(error);
        else resolve(stdout);
      },
    );
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${[file, ...args].join(' ')} took longer than ${timeoutMs} ms`));
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, KILL_GRACE_MS).unref();
    }, timeoutMs);
    timer.unref();
  });

/** `work`, or a rejection once `timeoutMs` passed. */
function bounded<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A short reason that carries no path: the error's code when it has one. */
const errorText = (error: unknown): string => {
  const code = (error as { readonly code?: unknown } | null)?.code;
  if (typeof code === 'string' && code !== '') return code;
  const message = error instanceof Error ? error.message : String(error);
  return (message.split('\n')[0] ?? '').replace(/\/\S+/gu, '…').slice(0, 160);
};

/** Linux: `/sys/class/power_supply/<name>/{type,scope,online,capacity,status}`.
 * A supply whose `scope` is `Device` powers a peripheral (a wireless mouse,
 * a keyboard), never the computer: it is skipped. */
export async function readLinuxPowerSupply(root: string): Promise<PowerState | null> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    // No power-supply folder at all: a machine that reports none.
    if ((error as { readonly code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
  const read = async (name: string, file: string): Promise<string | null> => {
    try {
      return (await readFile(join(root, name, file), 'utf8')).trim();
    } catch {
      return null;
    }
  };
  let mainsOnline: boolean | null = null;
  let battery: { readonly percent: number | null; readonly status: string } | null = null;
  for (const name of [...names].sort()) {
    if ((await read(name, 'scope')) === 'Device') continue;
    const type = await read(name, 'type');
    if (type === 'Mains' || type === 'USB') {
      const online = await read(name, 'online');
      if (online === '1') mainsOnline = true;
      else if (online === '0' && mainsOnline === null) mainsOnline = false;
    } else if (type === 'Battery' && battery === null) {
      // A battery without a `capacity` (only charge_now/charge_full, say)
      // has no known percent: never 0.
      const raw = await read(name, 'capacity');
      const capacity = raw === null || !/^\d+$/u.test(raw) ? null : Math.min(100, Number(raw));
      battery = { percent: capacity, status: (await read(name, 'status')) ?? '' };
    }
  }
  if (battery === null && mainsOnline === null) return null;
  const discharging = battery !== null && battery.status === 'Discharging';
  const source: PowerState['source'] = mainsOnline === true ? 'ac' : discharging || mainsOnline === false ? 'battery' : 'ac';
  return {
    source,
    percent: battery?.percent ?? null,
    charging: battery === null ? null : battery.status === 'Charging',
  };
}

export interface PowerReadOptions {
  readonly platform?: NodeJS.Platform;
  readonly run?: CommandRunner;
  /** Linux power-supply folder (test seam). */
  readonly sysRoot?: string;
  readonly timeoutMs?: number;
}

/** The power the computer runs on now, or why it is not known. */
export async function readPowerState(opts: PowerReadOptions = {}): Promise<PowerReading> {
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? POWER_READ_TIMEOUT_MS;
  try {
    if (platform === 'darwin') {
      const text = await bounded((opts.run ?? runCommand)('pmset', ['-g', 'batt'], timeoutMs), timeoutMs, 'pmset -g batt');
      const state = parsePmsetBatt(text);
      return state === null ? { state: null, note: 'pmset -g batt did not name a power source' } : { state, note: null };
    }
    if (platform === 'linux') {
      const state = await bounded(readLinuxPowerSupply(opts.sysRoot ?? '/sys/class/power_supply'), timeoutMs, 'the power-supply read');
      return state === null ? { state: null, note: 'no battery or power supply is reported' } : { state, note: null };
    }
    return { state: null, note: `power is not read on ${platform}` };
  } catch (error) {
    return { state: null, note: `power could not be read: ${errorText(error)}` };
  }
}

export interface ServiceClassReadOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly uid?: number;
  /** The process's parent: launchd is 1. */
  readonly parentPid?: number;
  readonly home?: string;
  /** The script this process runs (`process.argv[1]`). */
  readonly program?: string;
  readonly run?: CommandRunner;
  /** The unit file as JSON (`plutil -convert json`). */
  readonly readUnit?: (path: string) => Promise<unknown>;
  readonly timeoutMs?: number;
}

/**
 * install.sh's `service_ownership` rule on macOS, which `gru update` applies
 * before it rewrites a unit: the unit is `~/Library/LaunchAgents/<label>.plist`,
 * carries the installer's marker, runs `<…>/node <this install>/dist/main.js`
 * and names this instance in `GRU_COMMAND_HOME`.
 */
export function unitOwnedByInstaller(
  unit: unknown,
  facts: { readonly unitPath: string; readonly label: string; readonly home: string; readonly program: string | undefined; readonly instance: string | undefined },
): boolean {
  if (typeof unit !== 'object' || unit === null) return false;
  const { GruCommandManagedBy, ProgramArguments, EnvironmentVariables } = unit as Record<string, unknown>;
  const args = Array.isArray(ProgramArguments) ? (ProgramArguments as unknown[]) : [];
  const instance = typeof EnvironmentVariables === 'object' && EnvironmentVariables !== null
    ? (EnvironmentVariables as Record<string, unknown>)['GRU_COMMAND_HOME']
    : undefined;
  return (
    facts.label === SERVICE_LABEL &&
    facts.unitPath === join(facts.home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`) &&
    GruCommandManagedBy === INSTALL_MARKER &&
    args.length === 2 &&
    typeof args[0] === 'string' && /^\/.*\/node$/u.test(args[0]) &&
    facts.program !== undefined && args[1] === facts.program && facts.program.endsWith('/dist/main.js') &&
    (facts.instance ?? join(facts.home, '.gru-command')) === instance
  );
}

/**
 * The launchd class the service runs in, read from `launchctl print` for
 * the job launchd started it as (`XPC_SERVICE_NAME`). Null off macOS, when
 * launchd did not start it, or when launchd does not say.
 */
export async function readServiceClass(opts: ServiceClassReadOptions = {}): Promise<ServiceClass | null> {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  // launchd names the job it started in XPC_SERVICE_NAME, and is its
  // parent. A terminal's shell carries "0" or an app's name instead.
  const label = (opts.env ?? process.env)['XPC_SERVICE_NAME'];
  if ((opts.parentPid ?? process.ppid) !== 1) return null;
  if (label === undefined || !/^[A-Za-z][A-Za-z0-9._-]*$/u.test(label) || label.startsWith('application.')) return null;
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined) return null;
  const timeoutMs = opts.timeoutMs ?? POWER_READ_TIMEOUT_MS;
  const text = await bounded((opts.run ?? runCommand)('launchctl', ['print', `gui/${uid}/${label}`], timeoutMs), timeoutMs, 'launchctl print');
  const spawn = parseLaunchdSpawnType(text);
  if (spawn === null) return null;
  const unitPath = parseLaunchdUnitPath(text);
  let installedByGru = false;
  if (unitPath !== null) {
    const readUnit = opts.readUnit ?? (async (path: string): Promise<unknown> =>
      JSON.parse(await (opts.run ?? runCommand)('plutil', ['-convert', 'json', '-o', '-', path], timeoutMs)) as unknown);
    try {
      const unit = await bounded(readUnit(unitPath), timeoutMs, 'the unit read');
      const env = opts.env ?? process.env;
      installedByGru = unitOwnedByInstaller(unit, {
        unitPath,
        label,
        home: opts.home ?? homedir(),
        program: opts.program ?? process.argv[1],
        instance: env['GRU_COMMAND_HOME'],
      });
    } catch {
      installedByGru = false;
    }
  }
  return { ...spawn, installedByGru };
}

// ------------------------------------------------------------------
// The source the supervisor consumes
// ------------------------------------------------------------------

export interface StallContextSource {
  readonly platform: NodeJS.Platform;
  /** The longest the supervisor waits for {@link power} before it records
   * the stall without a reading. */
  readonly waitMs: number;
  /** Read once per recorded stall, after it ended. Never throws. */
  power(): Promise<PowerReading>;
  /** As read at boot; null until read, or when not known. */
  serviceClass(): ServiceClass | null;
}

type Log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

/** Start the boot read of the service class (one log line) and answer power
 * reads for the supervisor. */
export function startStallContext(opts: {
  readonly log: Log;
  readonly power?: PowerReadOptions;
  readonly serviceClass?: ServiceClassReadOptions;
}): StallContextSource {
  const platform = opts.power?.platform ?? process.platform;
  let known: ServiceClass | null = null;
  readServiceClass(opts.serviceClass)
    .then((serviceClass) => {
      known = serviceClass;
      if (serviceClass === null) return;
      opts.log(serviceClass.processType === 'interactive' ? 'info' : 'warn', 'service process class', {
        process_type: serviceClass.processType,
        launchd_spawn_type: serviceClass.spawnType,
        throttled_by_macos: serviceClass.processType !== 'interactive',
        installed_by_gru: serviceClass.installedByGru,
      });
    })
    .catch((error: unknown) => {
      opts.log('warn', 'service process class could not be read', { error: errorText(error) });
    });
  return {
    platform,
    waitMs: (opts.power?.timeoutMs ?? POWER_READ_TIMEOUT_MS) + KILL_GRACE_MS + 1_000,
    power: () => readPowerState(opts.power),
    serviceClass: () => known,
  };
}

/** The record fields for a power reading, how long it took, and the
 * service class. */
export function stallContextFields(power: PowerReading, readMs: number, serviceClass: ServiceClass | null): Record<string, unknown> {
  return {
    power: power.state === null ? null : { source: power.state.source, percent: power.state.percent, charging: power.state.charging },
    ...(power.note !== null ? { power_note: power.note } : {}),
    power_read_ms: Math.round(readMs),
    service_class: serviceClass === null ? null : serviceClass.processType,
  };
}
