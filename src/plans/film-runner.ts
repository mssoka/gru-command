import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LedgerApi, PlanFilmedPictureInput } from '../ledger/api.js';
import { PlanError } from '../ledger/plans.js';
import { mediaExtension, mediaKind, MediaError, validateMediaBytes } from '../media/store.js';
import {
  AgentBrowserDriver,
  CaptureCapError,
  CaptureToolError,
  filmBrowserEnv,
  runCli,
  ShotStepError,
  type CameraStep,
  type CliRunner,
  type WebCaptureDriver,
  type WebShotPlan,
} from '../media/web-adapter.js';
import {
  FILM_BYTES_MAX,
  FILM_ID,
  FILM_MS,
  FILM_PAGE_LOADS_MAX,
  FILM_VIEWPORTS,
  filmLabel,
  filmPictures,
  filmPictureDescription,
  type FilmOutcome,
  type PlanFilmRun,
} from './film.js';
import { planKey, planPicturesDir, plansRoot, writePictureFile } from './picture-store.js';

/**
 * GC's camera for Research (#722, docs/PLAN-ROOM.md "Research"): the owner
 * confirms an address and presses Start, and GC films it in a fresh
 * agent-browser session with an empty config and no inherited token or
 * proxy. Any address is allowed, local or public (owner ruling 2026-12-17);
 * there is no proxy, no domain allowlist and no egress probe. The run is
 * bounded (2 minutes, 50 MB, 12 page loads), cancellable with Stop, and
 * stores nothing unless every picture is ready: the pictures and the film's
 * end commit together.
 */

export const FILM_IMAGES_MAX_BYTES = 10_000_000;

export interface PlanFilmsOptions {
  readonly ledger: Pick<LedgerApi, 'startPlanFilm' | 'endPlanFilm' | 'storePlanFilmedPictures' | 'getPlanView'>;
  readonly dataDir: string;
  /** The camera driver; a fresh AgentBrowserDriver with a film-clean env by default. */
  readonly driver?: WebCaptureDriver;
  readonly runCli?: CliRunner;
  readonly baseEnv?: () => NodeJS.ProcessEnv;
  /** How long one film run may take; `FILM_MS` unless a test says. */
  readonly ms?: number;
  /** How many bytes one film run may store; `FILM_BYTES_MAX` unless a test says. */
  readonly bytesMax?: number;
  readonly now?: () => string;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  readonly log?: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export interface PlanFilms {
  /** The owner pressed Start: record the run and film it. Nothing runs before this. */
  start(planId: string, runId: string, value: unknown): PlanFilmRun;
  /** The owner pressed Stop: the film run still going ends as stopped. */
  stop(planId: string, filmId: string): PlanFilmRun;
  /** The plan was archived: stop its film run as archived. */
  archived(planId: string): void;
  /** Every film run still going has ended and been recorded. */
  idle(): Promise<void>;
  /** GC stops: every film run ends as stopped, and is recorded. */
  dispose(): Promise<void>;
}

interface ActiveFilm {
  readonly planId: string;
  readonly film: PlanFilmRun;
  readonly controller: AbortController;
  /** Who stopped it: the owner, archiving the plan, or GC shutting down. */
  why: 'owner' | 'archived' | 'closing' | null;
  timedOut: boolean;
  done: Promise<void>;
}

class FilmFailure extends Error {
  constructor(readonly outcome: FilmOutcome, readonly detail: string) {
    super(detail);
    this.name = 'FilmFailure';
  }
}

function reasonOf(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error).replace(/\s+/gu, ' ').trim();
  return text.length <= 300 ? text : `${text.slice(0, 300)}…`;
}

function cameraSteps(film: PlanFilmRun): readonly CameraStep[] {
  const steps: CameraStep[] = [{ action: 'open_url', url: film.url }];
  for (const step of film.steps) {
    if (step.action === 'open') continue;
    if (step.action === 'scroll') steps.push({ action: 'scroll', direction: step.direction, pixels: step.pixels });
    else if (step.action === 'press') steps.push({ action: 'press_link', name: step.name });
  }
  return steps;
}

function stoppedDetail(why: ActiveFilm['why']): string | null {
  if (why === 'archived') return 'the plan was archived';
  if (why === 'closing') return 'GC stopped while it was filming';
  return null;
}

export function createPlanFilmRunner(options: PlanFilmsOptions): PlanFilms {
  const { ledger, dataDir } = options;
  const log = options.log ?? (() => undefined);
  const ms = options.ms ?? FILM_MS;
  const bytesMax = options.bytesMax ?? FILM_BYTES_MAX;
  const now = options.now ?? (() => new Date().toISOString());
  const setTimer = options.setTimer ?? ((run: () => void, wait: number) => {
    const timer = setTimeout(run, wait);
    timer.unref();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));
  const driver: WebCaptureDriver = options.driver ?? new AgentBrowserDriver(
    options.runCli ?? runCli,
    () => filmBrowserEnv((options.baseEnv ?? (() => process.env))()),
  );
  const active = new Map<string, ActiveFilm>();
  let closing = false;
  const keyOf = (planId: string, filmId: string): string => `${planId}/${filmId}`;

  async function runFilm(entry: ActiveFilm): Promise<void> {
    const { planId } = entry;
    const film = entry.film;
    const workBase = join(plansRoot(dataDir), planKey(planId), 'film-runs');
    let workDir: string | null = null;
    let recorded = false;
    let timer: unknown = null;
    let outcome: FilmOutcome = 'failed';
    let detail: string | null = null;
    try {
      mkdirSync(workBase, { recursive: true, mode: 0o700 });
      workDir = mkdtempSync(join(workBase, `${film.id.toLowerCase()}-`));
      timer = setTimer(() => {
        entry.timedOut = true;
        entry.controller.abort();
      }, ms);
      const specs = filmPictures(film.id, film.kind);
      const pageLoads = { total: 0 };
      const outFiles = new Map<string, string>();
      for (const spec of specs) {
        if (entry.controller.signal.aborted) throw new Error('stopped');
        const viewport = FILM_VIEWPORTS[spec.viewport];
        const outFile = join(workDir, `${spec.key}.${spec.kind === 'clip' ? 'webm' : 'png'}`);
        outFiles.set(spec.key, outFile);
        const plan: WebShotPlan = {
          shotId: film.id,
          kind: spec.kind === 'clip' ? 'clip' : 'screenshot',
          viewport: { name: viewport.name, width: viewport.width, height: viewport.height },
          steps: cameraSteps(film),
        };
        await driver.shoot({
          baseUrl: film.url, plan, outFile, workDir, signal: entry.controller.signal,
          allowedDomains: null, pageLoads, maxPageLoads: FILM_PAGE_LOADS_MAX,
        });
      }
      if (entry.controller.signal.aborted) throw new Error('stopped');
      const at = now();
      const files = new Map<string, Buffer>();
      const inputs: PlanFilmedPictureInput[] = [];
      let totalBytes = 0;
      for (const spec of specs) {
        const outPath = outFiles.get(spec.key)!;
        const size = statSync(outPath).size;
        if (size > FILM_IMAGES_MAX_BYTES) {
          throw new FilmFailure('size', `the ${spec.kind === 'clip' ? 'clip' : 'picture'} is ${size.toLocaleString('en')} bytes; one picture or clip is at most 10 MB`);
        }
        const bytes = readFileSync(outPath);
        if (bytes.length > FILM_IMAGES_MAX_BYTES) {
          throw new FilmFailure('size', `the ${spec.kind === 'clip' ? 'clip' : 'picture'} is ${bytes.length.toLocaleString('en')} bytes; one picture or clip is at most 10 MB`);
        }
        let mediaType;
        try {
          mediaType = validateMediaBytes(bytes);
        } catch (error) {
          if (error instanceof MediaError) throw new FilmFailure('tool', `agent-browser made a file GC cannot keep: ${error.message}`);
          throw error;
        }
        if (spec.kind === 'clip' ? mediaKind(mediaType) !== 'video' : mediaKind(mediaType) !== 'image') {
          throw new FilmFailure('tool', `agent-browser made a ${mediaType} where a ${spec.kind} was asked for`);
        }
        totalBytes += bytes.length;
        if (totalBytes > bytesMax) {
          const cap = bytesMax >= 1_000_000 ? `${Math.round(bytesMax / 1_000_000)} MB` : `${bytesMax} bytes`;
          throw new FilmFailure('size', `the pictures would hold ${totalBytes.toLocaleString('en')} bytes, past the ${cap} cap`);
        }
        files.set(spec.key, bytes);
        const title = filmLabel(film.site, at);
        inputs.push({
          key: spec.key,
          filmed: { film: film.id, url: film.url, site: film.site, at },
          input: {
            kind: spec.kind,
            mediaType,
            title,
            description: filmPictureDescription({ url: film.url, at, kind: spec.kind, viewport: spec.viewport, local: film.local }),
            reads: [],
            width: null,
            height: null,
            bytes: bytes.length,
          },
        });
      }
      ledger.storePlanFilmedPictures(planId, film.id, inputs, (item) => {
        if (item.input.mediaType === 'image/svg+xml') throw new Error('filmed pictures are never SVG');
        const stored = writePictureFile(dataDir, planId, mediaExtension(item.input.mediaType), files.get(item.key)!);
        return {
          ...stored,
          remove: () => rmSync(join(planPicturesDir(dataDir, planId), stored.file), { force: true }),
        };
      }, at);
      recorded = true;
      outcome = 'done';
      detail = null;
    } catch (error) {
      if (error instanceof FilmFailure) {
        outcome = error.outcome;
        detail = error.detail;
      } else if (entry.timedOut) {
        outcome = 'time';
        detail = `it ran past ${Math.max(1, Math.round(ms / 60_000))} minutes`;
      } else if (entry.controller.signal.aborted) {
        outcome = 'stopped';
        detail = stoppedDetail(entry.why);
      } else if (error instanceof CaptureCapError) {
        outcome = 'pages';
        detail = `the page loaded more than ${FILM_PAGE_LOADS_MAX} times`;
      } else if (error instanceof ShotStepError) {
        outcome = 'step';
        detail = reasonOf(error);
      } else if (error instanceof CaptureToolError) {
        outcome = 'tool';
        detail = reasonOf(error);
      } else if (error instanceof PlanError && error.code === 'plan_archived') {
        outcome = 'stopped';
        detail = 'the plan was archived';
      } else {
        outcome = 'failed';
        detail = reasonOf(error);
      }
    } finally {
      if (timer !== null) clearTimer(timer);
      if (workDir !== null) rmSync(workDir, { recursive: true, force: true });
    }
    if (!recorded) {
      if (entry.timedOut) {
        outcome = 'time';
        detail = `it ran past ${Math.max(1, Math.round(ms / 60_000))} minutes`;
      } else if (entry.controller.signal.aborted) {
        outcome = 'stopped';
        detail = stoppedDetail(entry.why);
      }
      try {
        ledger.endPlanFilm(planId, film.id, { outcome, detail }, now());
      } catch (error) {
        log('error', 'film end not recorded', { plan_id: planId, film: film.id, outcome, error: reasonOf(error) });
        return;
      }
    }
    log(outcome === 'done' || outcome === 'stopped' ? 'info' : 'warn', 'film ended', {
      plan_id: planId, film: film.id, outcome, detail: detail === null ? null : detail.slice(0, 160),
    });
  }

  return {
    start(planId, runId, value): PlanFilmRun {
      if (closing) throw new Error('GC is shutting down: filming can run again once it is back');
      const film = ledger.startPlanFilm(planId, runId, value, now());
      const entry: ActiveFilm = {
        planId, film, controller: new AbortController(), why: null, timedOut: false, done: Promise.resolve(),
      };
      active.set(keyOf(planId, film.id), entry);
      log('info', 'film started', { plan_id: planId, film: film.id, run: film.run, kind: film.kind, local: film.local });
      entry.done = runFilm(entry).catch((error: unknown) => {
        log('error', 'film run failed inside GC', { plan_id: planId, film: film.id, error: reasonOf(error) });
      }).then(() => {
        active.delete(keyOf(planId, film.id));
      });
      return film;
    },
    stop(planId, filmId): PlanFilmRun {
      const view = ledger.getPlanView(planId);
      const film = (view.films ?? []).find((candidate) => candidate.id === filmId);
      if (film === undefined) {
        throw new PlanError('film_not_found', `plan "${planId}" has no film ${FILM_ID.test(filmId) ? `"${filmId}"` : 'by that id'}`);
      }
      const entry = active.get(keyOf(planId, filmId));
      if (entry === undefined || !film.running) throw new PlanError('film_ended', `film ${film.id} is not filming any more`);
      entry.why ??= 'owner';
      entry.controller.abort();
      log('info', 'film stopped by the owner', { plan_id: planId, film: filmId });
      return film;
    },
    archived(planId): void {
      for (const entry of active.values()) {
        if (entry.planId !== planId) continue;
        entry.why ??= 'archived';
        entry.controller.abort();
        log('info', 'film stopped: its plan was archived', { plan_id: planId, film: entry.film.id });
      }
    },
    async idle(): Promise<void> {
      await Promise.all([...active.values()].map((entry) => entry.done));
    },
    async dispose(): Promise<void> {
      closing = true;
      const running = [...active.values()];
      for (const entry of running) {
        entry.why ??= 'closing';
        entry.controller.abort();
      }
      await Promise.all(running.map((entry) => entry.done));
    },
  };
}
