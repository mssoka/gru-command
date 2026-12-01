import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLevel } from '../logger.js';
import type { ListenerOwner } from '../listener-probe.js';
import { readBuildInfo } from '../build-info.js';
import { runRollCommand, type RollCommandResult } from './runner.js';
import {
  ROLL_RECORD_SCHEMA_VERSION,
  type RollDrainRecord,
  type RollMarker,
  type RollPhase,
  type RollState,
  type RollMode,
  type RollWorkItem,
  updateRollState,
  writeRollMarker,
} from './state.js';

/**
 * Graceful self-roll state machine (issue #34 graduation heist).
 *
 * The service rolls ITSELF: preflight pulls/builds in the deploy clone
 * while the old process keeps serving, drain waits (bounded) for in-flight
 * work, swap writes the marker and exits so the OS service manager
 * relaunches the unit, and boot-time adoption verifies the new binary.
 *
 * Swap exit code — deliberately 75 (EX_TEMPFAIL), NOT 0. The shipped
 * units are `launchd KeepAlive {SuccessfulExit=false}` and
 * `systemd Restart=on-failure`: a clean exit(0) is a STOP and stays down,
 * so a roll finishing with exit(0) would leave the service dead until a
 * manual bounce. A non-zero maintenance exit is treated as restart-worthy
 * by both managers while `launchctl unload` / `systemctl stop` still stop
 * the unit for real (the stop removes the job; no restart arm applies).
 * This was verified against launchd on macOS with a scratch job: exit 0
 * stays down, exit 75 relaunches — and a descendant of the job that
 * unloads it is SIGTERM-killed with the job's process group (the exact
 * install.sh --update hang this lane removes).
 */
export const ROLL_SWAP_EXIT_CODE = 75;

/** Preflight command budgets: generous, bounded, and named in the failure. */
export const ROLL_NPM_CI_TIMEOUT_MS = 20 * 60_000;
export const ROLL_BUILD_TIMEOUT_MS = 15 * 60_000;

/** Artifacts a roll must find (or produce) before it is allowed to swap. */
const REQUIRED_ARTIFACTS: readonly string[] = [
  'dist/main.js',
  'dist/wizard/main.js',
  'dist/cli/config-generate.js',
  'dist/cli/service.js',
  'dist/runtime/review-mcp-server.mjs',
  'resources/perkins-code-review/policy.json',
  'tools/verify-perkins-resource.mjs',
  'web/dist/index.html',
];

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export type RollRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number },
) => Promise<RollCommandResult>;

export interface RollControllerOptions {
  readonly dataDir: string;
  /** The deploy clone (the checkout containing this dist). */
  readonly repoRoot: string;
  /** Bounded drain wait; 0 = do not wait (snapshot, abandon, swap). */
  readonly drainTimeoutMs: number;
  /** Poll interval while waiting for in-flight work to settle. */
  readonly drainPollMs?: number;
  readonly run?: RollRunner;
  /** In-flight review rounds + mid-turn agent sessions (empty = drained). */
  readonly probeInFlight: () => Promise<readonly RollWorkItem[]>;
  /** The SHA the deploy clone's dist is currently built from (fresh disk
   * stamp; null when unknown). Drives the rebuild-skip decision — after an
   * install.sh prebuild the clone is already stamped at the target. */
  readonly readBuiltSha: () => string | null;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newId?: () => string;
  readonly log?: Log;
  /**
   * Preflight ownership probe (owner incident 2026-09-23): returns the
   * process LISTENING on the instance port when it is not this process
   * (null when none / the platform has no probe). A foreign listener means
   * macOS's specific+wildcard coexistence may route loopback clients to a
   * squatter — the roll refuses instead of misreading a /health 200.
   */
  readonly probeForeignListener?: () => Promise<ListenerOwner | null>;
  /** Escalation hook fired when a foreign listener blocks a roll
   * (production posts an action-required notification). `roll` is the
   * refused roll, so the hook can tell who asked for it. */
  readonly onForeignListener?: (owner: ListenerOwner, roll: RollState) => void;
  /**
   * Invoked after the swap marker is durably on disk: production initiates
   * the graceful shutdown and exits with ROLL_SWAP_EXIT_CODE so the OS
   * service manager relaunches the unit. Tests record instead.
   */
  readonly onSwap: (state: RollState) => void;
}

export interface RollInput {
  readonly reason?: string;
  readonly requestedBy?: string;
  readonly forceBuild?: boolean;
  readonly mode?: RollMode;
  /** Skip the drain, as a terminal `gru update` does: swap as soon as
   * preflight passes and cut the work still in flight (boot recovery
   * resumes it). The board's Update button sends this. */
  readonly now?: boolean;
}

/** The unit templates a roll cannot apply. A self-roll relaunches the unit
 * already installed: rewriting it means unloading it, which from inside the
 * service stops the updater along with the service (install.sh's in-service
 * guard). Only `gru update` from a terminal refreshes the unit. */
export const ROLL_UNIT_TEMPLATE_PATHS: readonly string[] = ['install/launchd', 'install/systemd'];

/** A roll is already running in this process (HTTP 409). */
export class RollBusyError extends Error {
  constructor() {
    super('a roll is already in progress');
    this.name = 'RollBusyError';
  }
}

function detailOf(error: unknown): string {
  return String(error).replace(/[\r\n]+/gu, ' ').slice(0, 500);
}

function failureDetail(result: RollCommandResult): string {
  const text = result.stderr.trim() !== '' ? result.stderr.trim() : result.stdout.trim();
  return text.replace(/[\r\n]+/gu, ' ').slice(0, 500) || `exit code ${result.code}`;
}

export class RollController {
  private readonly opts: RollControllerOptions;
  private readonly log: Log;
  private readonly run: RollRunner;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly drainPollMs: number;
  private current: RollState | null = null;
  private busy = false;

  constructor(opts: RollControllerOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.run = opts.run ?? runRollCommand;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
    this.drainPollMs = opts.drainPollMs ?? 5_000;
  }

  isBusy(): boolean {
    return this.busy;
  }

  /** Latest in-memory record (the roll this process performed, if any). */
  state(): RollState | null {
    return this.current;
  }

  /**
   * Run one roll: preflight → drain → swap. Resolves with the terminal
   * record of THIS call (swap/done when relaunched, failed otherwise);
   * never rejects for operational failures — those become `failed` states
   * with the old service still serving. Throws RollBusyError when a roll
   * is already in progress in this process.
   */
  async roll(input: RollInput = {}): Promise<RollState> {
    if (this.busy) throw new RollBusyError();
    this.busy = true;
    try {
      return await this.runRoll(input);
    } finally {
      this.busy = false;
    }
  }

  private async runRoll(input: RollInput): Promise<RollState> {
    const startedMs = this.now();
    const rollId = (this.opts.newId ?? randomUUID)();
    let state: RollState = {
      schemaVersion: ROLL_RECORD_SCHEMA_VERSION,
      rollId,
      phase: 'preflight',
      mode: input.mode ?? 'update',
      ...(input.now === true ? { now: true } : {}),
      reason: input.reason ?? null,
      requestedBy: input.requestedBy ?? 'operator',
      repoRoot: this.opts.repoRoot,
      fromSha: null,
      toSha: null,
      startedAt: new Date(startedMs).toISOString(),
      updatedAt: new Date(startedMs).toISOString(),
      preflight: null,
      drain: null,
      error: null,
      verify: null,
    };
    state = updateRollState(this.opts.dataDir, state, {}, this.now);
    this.current = state;
    this.log('info', 'roll begin', {
      roll_id: rollId,
      mode: state.mode,
      now: state.now === true,
      repo_root: this.opts.repoRoot,
      reason: state.reason,
      requested_by: state.requestedBy,
      built_sha: this.opts.readBuiltSha(),
    });

    try {
      state = state.mode === 'restart'
        ? await this.restartPreflight(state)
        : await this.preflight(state, input.forceBuild === true);
    } catch (error) {
      return this.fail(state, 'preflight', error);
    }
    try {
      state = await this.drain(state);
    } catch (error) {
      // this.current carries the drain's last published progress.
      return this.fail(this.current ?? state, 'drain', error);
    }
    try {
      state = await this.swap(state);
      return state;
    } catch (error) {
      return this.fail(state, 'swap', error);
    }
  }

  // ------------------------------------------------------------------
  // a. preflight — pull + deps + build, all while the old process serves
  // ------------------------------------------------------------------

  private async preflight(state: RollState, forceBuild: boolean): Promise<RollState> {
    const started = this.now();
    const cwd = this.opts.repoRoot;

    await this.refuseForeignListener(state);

    const fromSha = await this.git(cwd, ['rev-parse', 'HEAD'], 'preflight');
    const dirty = await this.run('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd,
      timeoutMs: 60_000,
    });
    if (dirty.code !== 0) {
      throw new Error(`git status failed in the deploy clone: ${failureDetail(dirty)}`);
    }
    if (dirty.stdout.trim() !== '') {
      throw new Error(
        'refusing to roll a dirty deploy clone — commit, stash, or remove local changes first ' +
          `(git status reports ${dirty.stdout.trim().split('\n').length} entr(ies))`,
      );
    }

    // Refuse an update whose commits change the service unit BEFORE pulling
    // them: the relaunch would run the old unit, and a refused pull leaves
    // the checkout where it was, so asking again refuses again.
    const fetched = await this.run('git', ['fetch'], { cwd, timeoutMs: 5 * 60_000 });
    if (fetched.code !== 0) {
      throw new Error(`git fetch failed in the deploy clone: ${failureDetail(fetched)}`);
    }
    const unitDiff = await this.git(
      cwd,
      ['diff', '--name-only', 'HEAD', '@{upstream}', '--', ...ROLL_UNIT_TEMPLATE_PATHS],
      'preflight',
    );
    if (unitDiff !== '') {
      throw new Error(
        `this update changes the service unit (${unitDiff.split('\n').join(', ')}), which a self-update ` +
          `cannot apply — run gru update in a terminal (or ${join(cwd, 'install.sh')} --update)`,
      );
    }

    const pulled = await this.run('git', ['pull', '--ff-only'], { cwd, timeoutMs: 5 * 60_000 });
    if (pulled.code !== 0) {
      throw new Error(
        `fast-forward-only update failed; resolve divergence manually (no reset was attempted): ${failureDetail(pulled)}`,
      );
    }
    const toSha = await this.git(cwd, ['rev-parse', 'HEAD'], 'preflight');

    const builtSha = this.opts.readBuiltSha();
    const artifactsPresent = REQUIRED_ARTIFACTS.every((artifact) => existsSync(join(cwd, artifact)));
    let rebuilt = false;
    let skippedBuildReason: string | null = null;
    if (!forceBuild && builtSha !== null && builtSha === toSha && artifactsPresent) {
      skippedBuildReason = `already built at ${toSha}`;
      this.log('info', 'roll preflight: source already at the built sha — rebuild skipped', {
        roll_id: state.rollId,
        sha: toSha,
      });
    } else {
      this.log('info', 'roll preflight: installing dependencies', { roll_id: state.rollId, sha: toSha });
      const ci = await this.run('npm', ['ci', '--no-audit', '--no-fund'], {
        cwd,
        timeoutMs: ROLL_NPM_CI_TIMEOUT_MS,
      });
      if (ci.code !== 0) throw new Error(`npm ci failed: ${failureDetail(ci)}`);
      this.log('info', 'roll preflight: building service and local CLIs', { roll_id: state.rollId });
      const build = await this.run('npm', ['run', 'build'], { cwd, timeoutMs: ROLL_BUILD_TIMEOUT_MS });
      if (build.code !== 0) throw new Error(`npm run build failed: ${failureDetail(build)}`);
      this.log('info', 'roll preflight: building web UI', { roll_id: state.rollId });
      const web = await this.run('npm', ['run', 'build:web'], { cwd, timeoutMs: ROLL_BUILD_TIMEOUT_MS });
      if (web.code !== 0) throw new Error(`npm run build:web failed: ${failureDetail(web)}`);
      rebuilt = true;
      for (const artifact of REQUIRED_ARTIFACTS) {
        if (!existsSync(join(cwd, artifact))) {
          throw new Error(`build did not produce ${artifact}`);
        }
      }
      const stamped = readBuildInfo(cwd);
      if (stamped.rev !== toSha) {
        throw new Error(
          `build stamp mismatch: dist/build-rev.json says ${stamped.rev ?? '<missing>'} but the checkout is at ${toSha}`,
        );
      }
    }

    const headAfterBuild = await this.git(cwd, ['rev-parse', 'HEAD'], 'preflight');
    if (headAfterBuild !== toSha) {
      throw new Error(`checkout moved during preflight: expected ${toSha}, found ${headAfterBuild}`);
    }

    const preflight = {
      fromSha,
      toSha,
      pulled: fromSha !== toSha,
      rebuilt,
      skippedBuildReason,
      durationMs: this.now() - started,
    };
    this.log('info', 'roll preflight complete', {
      roll_id: state.rollId,
      from_sha: fromSha,
      to_sha: toSha,
      pulled: preflight.pulled,
      rebuilt,
      duration_ms: preflight.durationMs,
    });
    const next = updateRollState(
      this.opts.dataDir,
      state,
      { phase: 'drain', fromSha, toSha, preflight },
      this.now,
    );
    this.current = next;
    return next;
  }

  // ------------------------------------------------------------------
  // b. drain — bounded wait for in-flight rounds and mid-turn minions
  // ------------------------------------------------------------------

  private async drain(state: RollState): Promise<RollState> {
    const started = this.now();
    // A `now` roll probes once, records what it cuts, and swaps.
    const bound = state.now === true ? 0 : this.opts.drainTimeoutMs;
    const deadline = started + bound;
    const startedAt = new Date(started).toISOString();
    const deadlineAt = new Date(deadline).toISOString();
    let live = state;
    let inFlightAtStart: readonly RollWorkItem[] = [];
    let lastKey = '';
    let abandoned: readonly RollWorkItem[] = [];
    let drained = false;
    for (;;) {
      const inFlight = await this.opts.probeInFlight();
      const checked = this.now();
      const key = JSON.stringify(
        [...inFlight].map((item) => `${item.kind}:${item.id}:${item.status}`).sort(),
      );
      if (inFlight.length === 0) {
        drained = true;
        break;
      }
      if (inFlightAtStart.length === 0) inFlightAtStart = inFlight;
      // Live progress for GET /api/roll and the CLI countdown; a failure
      // mid-drain records from this.current, so it keeps the last progress.
      live = updateRollState(
        this.opts.dataDir,
        live,
        { draining: { startedAt, deadlineAt, checkedAt: new Date(checked).toISOString(), inFlight } },
        this.now,
      );
      this.current = live;
      if (key !== lastKey) {
        lastKey = key;
        this.log('info', 'roll drain waiting on in-flight work', {
          roll_id: state.rollId,
          in_flight: inFlight,
        });
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        abandoned = inFlight;
        this.log(
          'warn',
          state.now === true
            ? 'roll skips the drain (now) — cutting work in flight; boot recovery resumes it'
            : 'roll drain bound reached — proceeding with work still in flight',
          { roll_id: state.rollId, drain_timeout_ms: bound, abandoned },
        );
        break;
      }
      await this.sleep(Math.max(1, Math.min(this.drainPollMs, remaining)));
    }
    if (drained) {
      this.log('info', 'roll drain complete', {
        roll_id: state.rollId,
        in_flight_at_start: inFlightAtStart,
        waited_ms: this.now() - started,
      });
    }
    const drain: RollDrainRecord = {
      startedAt,
      deadlineAt,
      waitedMs: this.now() - started,
      drained,
      inFlightAtStart,
      abandoned,
    };
    const next = updateRollState(this.opts.dataDir, live, { phase: 'swap', drain, draining: null }, this.now);
    this.current = next;
    return next;
  }

  /** A restart (#463) relaunches the build already on disk: no dirty-tree
   * check, no pull, no build. Its target is that build's own stamp, which
   * the relaunched service must report on /health — read from disk with no
   * fallback (readBuiltSha falls back to the running build's identity). */
  private async restartPreflight(state: RollState): Promise<RollState> {
    const started = this.now();
    await this.refuseForeignListener(state);
    const built = readBuildInfo(this.opts.repoRoot).rev;
    if (built === null) {
      throw new Error(`the Gru Command checkout has no build stamp (dist/build-rev.json) — build it with ${join(this.opts.repoRoot, 'install.sh')} --update (that also restarts the service)`);
    }
    for (const artifact of REQUIRED_ARTIFACTS) {
      if (!existsSync(join(this.opts.repoRoot, artifact))) {
        throw new Error(`a restart needs a complete build, but ${artifact} is missing — rebuild with ${join(this.opts.repoRoot, 'install.sh')} --update (that also restarts the service)`);
      }
    }
    const preflight = {
      fromSha: built,
      toSha: built,
      pulled: false,
      rebuilt: false,
      skippedBuildReason: `restart: relaunching the build at ${built}`,
      durationMs: this.now() - started,
    };
    this.log('info', 'roll preflight complete (restart: no pull, no build)', { roll_id: state.rollId, sha: built });
    const next = updateRollState(this.opts.dataDir, state, { phase: 'drain', fromSha: built, toSha: built, preflight }, this.now);
    this.current = next;
    return next;
  }

  /** Port ownership FIRST (owner incident 2026-09-23): a foreign listener
   * on the instance port makes the post-swap /health verification
   * meaningless (the squatter answers). Refuse before any pull/build — the
   * old service keeps serving. */
  private async refuseForeignListener(state: RollState): Promise<void> {
    const foreign = await this.opts.probeForeignListener?.();
    if (foreign === undefined || foreign === null) return;
    try {
      this.opts.onForeignListener?.(foreign, state);
    } catch (error) {
      this.log('error', 'foreign-listener escalation failed', {
        roll_id: state.rollId,
        error: detailOf(error),
      });
    }
    throw new Error(
      `the instance port is held by a foreign process (pid ${foreign.pid}` +
        `${foreign.command === '' ? '' : `, ${foreign.command}`}) — refusing to roll; stop the squatter first (action required)`,
    );
  }

  // ------------------------------------------------------------------
  // c. swap — marker on disk, then hand control to the relaunch path
  // ------------------------------------------------------------------

  private async swap(state: RollState): Promise<RollState> {
    const toSha = state.toSha;
    if (toSha === null) throw new Error('swap without a preflight target sha');
    if (state.mode === 'restart') {
      // A restart never reads git: the relaunch runs whatever dist holds.
      const built = readBuildInfo(this.opts.repoRoot).rev;
      if (built !== toSha) {
        throw new Error(`the build changed during the restart drain: expected ${toSha}, found ${built ?? 'no build stamp'}`);
      }
    } else {
      const head = await this.git(this.opts.repoRoot, ['rev-parse', 'HEAD'], 'swap');
      if (head !== toSha) {
        throw new Error(`checkout moved after preflight: expected ${toSha}, found ${head}`);
      }
    }
    const marker: RollMarker = {
      schemaVersion: ROLL_RECORD_SCHEMA_VERSION,
      rollId: state.rollId,
      fromSha: state.fromSha,
      toSha,
      markedAt: new Date(this.now()).toISOString(),
      reason: state.reason,
      requestedBy: state.requestedBy,
    };
    writeRollMarker(this.opts.dataDir, marker);
    const next = updateRollState(this.opts.dataDir, state, { phase: 'swap' }, this.now);
    this.current = next;
    this.log('info', 'roll swap: marker written — exiting for supervised relaunch', {
      roll_id: state.rollId,
      from_sha: state.fromSha,
      to_sha: toSha,
      exit_code: ROLL_SWAP_EXIT_CODE,
    });
    this.opts.onSwap(next);
    return next;
  }

  // ------------------------------------------------------------------

  private async git(cwd: string, args: readonly string[], phase: RollPhase): Promise<string> {
    const result = await this.run('git', args, { cwd, timeoutMs: 60_000 });
    if (result.code !== 0) {
      throw new Error(`${phase}: git ${args.join(' ')} failed: ${failureDetail(result)}`);
    }
    return result.stdout.trim();
  }

  private fail(state: RollState, phase: RollPhase, error: unknown): RollState {
    const detail = detailOf(error);
    const next = updateRollState(
      this.opts.dataDir,
      state,
      { phase: 'failed', error: { phase, detail } },
      this.now,
    );
    this.current = next;
    this.log('error', 'roll failed — old service keeps serving', {
      roll_id: state.rollId,
      phase,
      detail,
    });
    return next;
  }
}
