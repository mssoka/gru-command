import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactCredentials } from '../redaction.js';
import type { PlannedCapture, ShotKind, ShotStep, ShotViewport } from './shot-list.js';

/**
 * The camera's web adapter (PR media, docs/PR-MEDIA.md "GC's camera"): it
 * films one planned capture by driving the `agent-browser` CLI against the
 * app the run started on a loopback port.
 *
 * Isolation is the point. The camera never touches the owner's browser,
 * profile or accounts, and never visits anything but the lane's app:
 *
 * - every command names a fresh `--session` and an empty `--config` file the
 *   run wrote, so neither `~/.agent-browser/config.json` nor a repository's
 *   `agent-browser.json` (the command runs in the run's private folder,
 *   never the lane) can point it at a profile, an extension or a proxy;
 * - every `AGENT_BROWSER_*` variable of the service's environment is
 *   dropped;
 * - `--allowed-domains` names only the app's loopback host, so a step that
 *   navigates elsewhere fails instead of loading it.
 *
 * Commands run with an argv (no shell), each bounded in time and stopped by
 * the run's signal. The session is closed whatever the outcome.
 */

/** A step GC's camera can film: the PR media shot list's steps, and the
 * Research film steps (a whole address, a scroll, a named link). */
export type CameraStep = ShotStep
  | { readonly action: 'open_url'; readonly url: string }
  | { readonly action: 'scroll'; readonly direction: 'down' | 'up' | 'left' | 'right'; readonly pixels: number }
  | { readonly action: 'press_link'; readonly name: string };

/** One capture's plan as the adapter films it (PlannedCapture fits). */
export interface WebShotPlan {
  readonly shotId: string;
  readonly kind: ShotKind;
  readonly viewport: ShotViewport;
  readonly steps: readonly CameraStep[];
}

/** One capture to film. */
export interface WebShotRequest {
  /** The app's origin for this run (`http://127.0.0.1:<port>`), or the page
   * address for an `open_url` step. */
  readonly baseUrl: string;
  readonly plan: WebShotPlan | PlannedCapture;
  /** Absolute path of the file to write (`.png` still, `.webm` clip). */
  readonly outFile: string;
  /** The run's private folder: the adapter's config and working directory. */
  readonly workDir: string;
  readonly signal: AbortSignal;
  /** Hosts for `--allowed-domains`: undefined keeps PR media's loopback host
   * only; null passes none (Research films any confirmed address, #722). */
  readonly allowedDomains?: readonly string[] | null;
  /** Shared page-load counter across a film run's captures; the adapter
   * keeps it current from agent-browser's request log. */
  readonly pageLoads?: { total: number };
  /** End the capture (CaptureCapError) past this many document loads. */
  readonly maxPageLoads?: number;
}

/** A step of the shot list failed against the app: the shot list's or the
 * app's fault, not the camera's. */
export class ShotStepError extends Error {
  constructor(readonly shotId: string, readonly step: number, message: string) {
    super(message);
    this.name = 'ShotStepError';
  }
}

/** The camera cannot film web shots on this host (the tool is missing or
 * broken): infrastructure, retried later. */
export class CaptureToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureToolError';
  }
}

/** The page passed a run's cap (Research filming, #722): a named failure. */
export class CaptureCapError extends Error {
  constructor(readonly cap: 'page_loads', message: string) {
    super(message);
    this.name = 'CaptureCapError';
  }
}

export interface WebCaptureDriver {
  /** Null when the host can film `plans`; otherwise what to install or fix.
   * A clip needs more of the host than a still does, so the plans say which
   * tools the run will use. */
  probe(signal: AbortSignal, plans: readonly PlannedCapture[]): Promise<string | null>;
  /** Film one capture into `outFile`. Throws {@link ShotStepError} or
   * {@link CaptureToolError}. */
  shoot(request: WebShotRequest): Promise<void>;
}

/** The result of one CLI call. */
export interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Spawn failure (`ENOENT` = not installed), timeout or stop. */
  readonly error: string | null;
}

export type CliRunner = (
  argv: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number; readonly signal: AbortSignal },
) => Promise<CliResult>;

export const AGENT_BROWSER_BIN = 'agent-browser';
/** agent-browser encodes a recording through the host's ffmpeg; a still
 * needs none. */
export const FFMPEG_BIN = 'ffmpeg';
/** One action's wait (the tool's own default timeout). */
export const WEB_STEP_TIMEOUT_MS = 15_000;
/** Slack the process gets past its action timeout before it is killed. */
const COMMAND_SLACK_MS = 15_000;
/** The session close: given time on an ordinary run, bounded tightly when
 * the run was stopped (a stopping service waits for it). A browser that
 * outlives it works in the run's folder: the run's own cleanup ends it, or
 * the next boot does. */
const CLOSE_TIMEOUT_MS = 30_000;
const STOPPED_CLOSE_TIMEOUT_MS = 3_000;
/** A clip keeps rolling this long after its last step, so the result shows. */
export const CLIP_TAIL_MS = 1_000;
const DETAIL_MAX_CHARS = 300;

export const runCli: CliRunner = (argv, options) =>
  new Promise((resolveRun) => {
    const [file, ...args] = argv;
    if (file === undefined) {
      resolveRun({ code: null, stdout: '', stderr: '', error: 'empty command' });
      return;
    }
    execFile(file, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      signal: options.signal,
      maxBuffer: 1024 * 1024,
      encoding: 'utf-8',
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolveRun({ code: 0, stdout, stderr, error: null });
        return;
      }
      const failure = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean };
      if (typeof failure.code === 'number') {
        resolveRun({ code: failure.code, stdout, stderr, error: null });
        return;
      }
      resolveRun({ code: null, stdout, stderr, error: failure.killed === true ? 'timed out' : String(failure.code ?? failure.message) });
    });
  });

/** The service environment minus every `AGENT_BROWSER_*` override, plus the
 * camera's own action timeout. */
export function cameraBrowserEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith('AGENT_BROWSER_')) env[key] = value;
  }
  env['AGENT_BROWSER_DEFAULT_TIMEOUT'] = String(WEB_STEP_TIMEOUT_MS);
  return env;
}

/** What agent-browser needs from the host environment to start and draw a
 * page. An allowlist, not a denylist: nothing else (no GC token, cloud key,
 * database URL, proxy or configuration pointer) reaches the film camera. */
const FILM_ENV_ALLOW: ReadonlySet<string> = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'TEMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TERM',
  'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'DISPLAY', 'WAYLAND_DISPLAY',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'FONTCONFIG_PATH',
]);

/** The environment a Research film run's camera gets: a small allowlist of
 * what a browser needs, and no GC token, secret, proxy or configuration
 * variable (#722: the page runs in GC's own browser, with no pairing token
 * and no proxy). */
export function filmBrowserEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (FILM_ENV_ALLOW.has(key)) env[key] = value;
  }
  env['AGENT_BROWSER_DEFAULT_TIMEOUT'] = String(WEB_STEP_TIMEOUT_MS);
  return env;
}

/** ANSI escape sequences (colors, cursor moves): built from the escape
 * character so the pattern holds no literal control character. */
const ANSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[A-Za-z]`, 'gu');

/** Text with its ANSI escape sequences removed. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function detail(result: CliResult): string {
  const text = stripAnsi(result.error ?? `${result.stdout}\n${result.stderr}`)
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .join(' ');
  const bounded = text.length <= DETAIL_MAX_CHARS ? text : `${text.slice(0, DETAIL_MAX_CHARS)}…`;
  return redactCredentials(bounded === '' ? `exit ${String(result.code)}` : bounded);
}

function describeStep(step: CameraStep): string {
  switch (step.action) {
    case 'open': return `open ${JSON.stringify(step.path)}`;
    case 'open_url': return `open ${JSON.stringify(step.url)}`;
    case 'click': return `click ${JSON.stringify(step.selector)}`;
    case 'type': return `type into ${JSON.stringify(step.selector)}`;
    case 'wait_for_text': return `wait for text ${JSON.stringify(step.text)}`;
    case 'scroll': return `scroll ${step.direction} ${step.pixels}`;
    case 'press_link': return `press link ${JSON.stringify(step.name)}`;
  }
}

/** The agent-browser arguments for one step (after the session options). */
export function stepArgs(step: CameraStep, baseUrl: string): readonly string[] {
  switch (step.action) {
    case 'open': return ['open', `${baseUrl}${step.path}`];
    case 'open_url': return ['open', step.url];
    case 'click': return ['click', step.selector];
    case 'scroll': return ['scroll', step.direction, String(step.pixels)];
    case 'press_link': return ['find', 'role', 'link', 'click', '--name', step.name];
    // "type" replaces the field's value: a shot shows one deterministic state.
    case 'type': return ['fill', step.selector, step.text];
    case 'wait_for_text': return ['wait', '--text', step.text];
  }
}

export type { PlannedCapture };

/** The `agent-browser` driver. */
export class AgentBrowserDriver implements WebCaptureDriver {
  constructor(
    private readonly run: CliRunner = runCli,
    private readonly baseEnv: () => NodeJS.ProcessEnv = () => process.env,
  ) {}

  async probe(signal: AbortSignal, plans: readonly PlannedCapture[]): Promise<string | null> {
    const options = { cwd: process.cwd(), env: cameraBrowserEnv(this.baseEnv()), timeoutMs: 30_000, signal };
    const result = await this.run([AGENT_BROWSER_BIN, '--version'], options);
    if (result.error === 'ENOENT') {
      return 'agent-browser is not installed on the Gru Command host: run `npm install -g agent-browser && agent-browser install`';
    }
    if (result.code !== 0 || !/agent-browser/iu.test(result.stdout)) return `agent-browser --version failed: ${detail(result)}`;
    // Learned here, before anything is served: without ffmpeg a recording
    // runs every step and fails only when it is stopped.
    if (!plans.some((plan) => plan.kind === 'clip')) return null;
    const encoder = await this.run([FFMPEG_BIN, '-version'], options);
    if (encoder.code === 0) return null;
    if (encoder.error === 'ENOENT') {
      return 'a clip needs ffmpeg on the Gru Command host (agent-browser records through it): install it, for example `brew install ffmpeg` or `apt install ffmpeg`. Screenshots need none';
    }
    return `ffmpeg -version failed, and a clip is recorded through it: ${detail(encoder)}`;
  }

  async shoot(request: WebShotRequest): Promise<void> {
    const { plan } = request;
    const host = new URL(request.baseUrl).hostname.replace(/^\[|\]$/gu, '');
    const config = join(request.workDir, `agent-browser-${randomUUID()}.json`);
    writeFileSync(config, '{}\n', { mode: 0o600, flag: 'wx' });
    const session = `gc-capture-${randomUUID().slice(0, 8)}`;
    const env = cameraBrowserEnv(this.baseEnv());
    const base = [AGENT_BROWSER_BIN, '--config', config, '--session', session];
    const domains = request.allowedDomains === undefined ? [host] : request.allowedDomains;
    if (domains !== null && domains.length > 0) base.push('--allowed-domains', domains.join(','));
    const call = (args: readonly string[]): Promise<CliResult> =>
      this.run([...base, ...args], { cwd: request.workDir, env, timeoutMs: WEB_STEP_TIMEOUT_MS + COMMAND_SLACK_MS, signal: request.signal });
    const must = async (args: readonly string[], what: string, step: number | null): Promise<CliResult> => {
      const result = await call(args);
      if (result.code === 0) return result;
      if (result.error === 'ENOENT') throw new CaptureToolError('agent-browser is not installed on the Gru Command host');
      if (request.signal.aborted) throw new CaptureToolError('the capture run was stopped');
      // No exit status (killed past its bound, or never started): the tool
      // failed, not the step. A step's own failure is a non-zero exit.
      if (result.code === null || result.error !== null) throw new CaptureToolError(`agent-browser ${what} did not finish: ${detail(result)}`);
      if (step === null) throw new CaptureToolError(`agent-browser ${what} failed: ${detail(result)}`);
      throw new ShotStepError(plan.shotId, step, `shot "${plan.shotId}" step ${step + 1} (${what}) failed at ${plan.viewport.name}: ${detail(result)}`);
    };
    const baseLoads = request.pageLoads?.total ?? 0;
    /** Ask agent-browser for its tracked requests; the first call starts
     * tracking on the page it is on, the second reads what it saw. */
    const requestLog = async (): Promise<number> => {
      const result = await must(['network', 'requests', '--json'], 'network requests', null);
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout) as unknown;
      } catch {
        throw new CaptureToolError(`agent-browser network requests did not answer as JSON: ${detail(result)}`);
      }
      const requests = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { readonly data?: { readonly requests?: unknown } }).data?.requests
        : undefined;
      if (!Array.isArray(requests)) throw new CaptureToolError('agent-browser network requests did not answer as expected');
      return requests.filter((item) => typeof item === 'object' && item !== null && !Array.isArray(item)
        && (item as { readonly resourceType?: unknown }).resourceType === 'document').length;
    };
    const checkPageLoads = async (manual: number): Promise<void> => {
      if (request.maxPageLoads === undefined) return;
      const documents = await requestLog();
      const total = baseLoads + manual + documents;
      if (request.pageLoads !== undefined) request.pageLoads.total = total;
      if (total > request.maxPageLoads) {
        throw new CaptureCapError('page_loads', `the page loaded ${total} times, past the ${request.maxPageLoads}-page cap`);
      }
    };
    const viewport = ['set', 'viewport', String(plan.viewport.width), String(plan.viewport.height)];
    // A clip's first take: see below. In the run's folder, never a capture.
    const warmUp = join(request.workDir, `warm-up-${randomUUID()}.webm`);
    try {
      const [first, ...rest] = plan.steps;
      if (first === undefined || (first.action !== 'open' && first.action !== 'open_url')) {
        throw new ShotStepError(plan.shotId, 0, `shot "${plan.shotId}" must start with an open step`);
      }
      if (plan.kind === 'clip') {
        // A clip is filmed at the shot's viewport, as a still is. The tool
        // opens a recording in a fresh context at its own default size,
        // whatever viewport was set before, and fixes the frame size when a
        // recording starts. So the first take only opens the page; the
        // viewport is set on that page; and the recording is restarted into
        // the real file, which takes the viewport as its frame and keeps the
        // page as it is. The clip shows the flow from the first page and
        // rolls a moment past the last step.
        const firstUrl = first.action === 'open_url' ? first.url : `${request.baseUrl}${first.path}`;
        await must(['record', 'start', warmUp, firstUrl], describeStep(first), 0);
        await must(viewport, 'set viewport', null);
        await must(['record', 'restart', request.outFile], 'record restart', null);
        // The recording's two page loads are counted by hand; tracking starts
        // on the page that plays the rest of the steps. agent-browser tracks
        // one page, so redirects on the recording's own first load and popup
        // tabs are not in its request log (docs/PLAN-ROOM.md, "Research").
        if (request.maxPageLoads !== undefined) await requestLog();
        for (const [index, step] of rest.entries()) await must(stepArgs(step, request.baseUrl), describeStep(step), index + 1);
        await must(['wait', String(CLIP_TAIL_MS)], 'clip tail', null);
        await must(['record', 'stop'], 'record stop', null);
        await checkPageLoads(2);
      } else {
        if (request.maxPageLoads !== undefined) await requestLog();
        await must(viewport, 'set viewport', null);
        for (const [index, step] of plan.steps.entries()) await must(stepArgs(step, request.baseUrl), describeStep(step), index);
        await checkPageLoads(0);
        await must(['screenshot', request.outFile], 'screenshot', null);
      }
    } finally {
      rmSync(warmUp, { force: true });
      // Best effort, and never under the run's signal (a stopped run still
      // closes its browser): a session left open ends with the tool's daemon.
      await this.run([...base, 'close'], {
        cwd: request.workDir, env, timeoutMs: request.signal.aborted ? STOPPED_CLOSE_TIMEOUT_MS : CLOSE_TIMEOUT_MS, signal: new AbortController().signal,
      })
        .catch(() => undefined);
    }
  }
}
