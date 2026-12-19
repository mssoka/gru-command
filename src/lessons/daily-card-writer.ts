/**
 * The daily card's writer (daily-card.ts): at most one small call per UTC
 * day and lesson. A fresh isolated session on Bob's runtime and model,
 * registered on Perkins's pool role (DAILY_CARD_SESSION_ROLE), never Gru's
 * chat session or resident Bob, which it never touches, sees the lesson
 * alone, has no tools but `gc_submit_daily_card`, and its answer is
 * checked in code. The card is cached durably (daily-card-store.ts), so a
 * restart never pays for it again.
 *
 * It never runs on the snapshot path: a timer checks every 5 minutes (and
 * once at start) whether the day's lesson has a card. It never waits on or
 * blocks a minion: it takes a session place only when one is free now, and
 * a review turn only when one is free now; otherwise it tries again at the
 * next check, holding nothing. A try that fails is tried again an hour
 * later, at most 3 tries per lesson; then the card keeps its fallback words
 * until the next day's lesson. A try cut short by a usage limit is tried
 * again an hour later too, and is not one of the 3.
 */

import { mkdirSync } from 'node:fs';
import type { LogLevel } from '../logger.js';
import { promptWithTerminalVerdict } from '../runtime/prompt-verdict.js';
import { isRateLimitErrorText, type PacingGate, type PacingLease } from '../runtime/pacing.js';
import type { Role, RuntimeId } from '../config.js';
import type { AgentHandle, IsolatedReviewPolicy, NativeAgentTool, SpawnOptions } from '../runtime/types.js';
import type { DailyLessonView } from './daily.js';
import {
  adageProblem,
  bannedWords,
  dailyCard,
  dailyCardKey,
  dailyCardPrompt,
  phrasesProblem,
  DAILY_CARD_SUBMIT_TOOL,
  DAILY_CARD_SYSTEM_PROMPT,
  GIF_PHRASES_MAX,
  type DailyCard,
  type WrittenCard,
} from './daily-card.js';
import type { DailyCardEntry, DailyCardOutcome, DailyCardStore } from './daily-card-store.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export const DAILY_CARD_CHECK_MS = 5 * 60_000;
export const DAILY_CARD_RETRY_MS = 60 * 60_000;
export const DAILY_CARD_ATTEMPTS = 3;
export const DAILY_CARD_TIMEOUT_MS = 2 * 60_000;
/** Answers the session may send: one, and one more after a refusal. */
const SUBMISSIONS = 2;

export interface DailyCardWriterDeps {
  readonly store: DailyCardStore;
  /** The day and its lesson (main: the Break Room's lesson cache). */
  readonly lesson: () => { readonly date: string; readonly lesson: DailyLessonView | null };
  /** Lessons on and `[lessons] daily_card_writer` on. Off: no call, ever;
   * the card shows its fallback words. */
  readonly enabled: () => boolean;
  /** A GIPHY key is set: ask for GIF moods too. */
  readonly wantPhrases: boolean;
  /** Names a card may never carry besides the lesson's own (main: the
   * managed repositories). */
  readonly names?: () => readonly string[];
  /** A session place if one is free now, or null; its release. */
  readonly tryPlace: () => (() => void) | null;
  /** A review turn if one is free now, or null (never a queued wait). */
  readonly tryTurn: (id: string) => Promise<{ release(): void } | null>;
  /** A fresh isolated session on Bob's model (dailyCardSpawnOptions), on
   * `place`, which it then owns, a failed spawn included (main: the
   * registry releases it). */
  readonly spawn: (policy: IsolatedReviewPolicy, place: () => void, signal: AbortSignal) => Promise<AgentHandle>;
  readonly dispose: (handle: AgentHandle) => Promise<void>;
  readonly limitPatterns?: readonly RegExp[];
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly setInterval?: (run: () => void, ms: number) => { unref?: () => void };
  readonly clearInterval?: (timer: unknown) => void;
  readonly log?: Log;
}

/** What one check did (for the log and the tests). */
export type DailyCardTick =
  | 'off'
  | 'no-lesson'
  | 'busy'
  | 'cached'
  | 'gave-up'
  | 'later'
  | 'no-place'
  | 'no-turn'
  | Exclude<DailyCardOutcome, null>;

export class DailyCardWriter {
  private readonly deps: DailyCardWriterDeps;
  private readonly log: Log;
  private running: Promise<DailyCardTick> | null = null;
  private timer: unknown = null;
  private readonly stopping = new AbortController();

  constructor(deps: DailyCardWriterDeps) {
    this.deps = deps;
    this.log = deps.log ?? (() => {});
  }

  /** The card for the snapshot: the cache only, never a call. */
  card(date: string, lesson: DailyLessonView | null): DailyCard | null {
    if (lesson === null) return null;
    const entry = this.deps.enabled() ? this.deps.store.get(dailyCardKey(date, lesson)) : undefined;
    const written: WrittenCard | null = entry?.adage === null || entry?.adage === undefined
      ? null
      : { adage: entry.adage, phrases: entry.phrases };
    return dailyCard(lesson, date, written, this.deps.wantPhrases);
  }

  /** Check now, then every 5 minutes. */
  start(): void {
    if (this.timer !== null) return;
    const every = this.deps.setInterval ?? ((run, ms) => setInterval(run, ms));
    const timer = every(() => { void this.tick(); }, DAILY_CARD_CHECK_MS);
    timer.unref?.();
    this.timer = timer;
    void this.tick();
  }

  /** Stop the checks and end a try under way. */
  async stop(): Promise<void> {
    if (this.timer !== null) (this.deps.clearInterval ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>)))(this.timer);
    this.timer = null;
    this.stopping.abort();
    await this.running?.catch(() => undefined);
  }

  /** One check: write the day's card when it has none and a try is due. */
  tick(): Promise<DailyCardTick> {
    if (this.running !== null) return Promise.resolve('busy');
    const run = this.check().catch((error: unknown) => {
      this.log('error', 'Break Room card check failed', { error: reasonOf(error) });
      return 'failed' as const;
    }).finally(() => { this.running = null; });
    this.running = run;
    return run;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async check(): Promise<DailyCardTick> {
    if (this.stopping.signal.aborted || !this.deps.enabled()) return 'off';
    const { date, lesson } = this.deps.lesson();
    if (lesson === null) return 'no-lesson';
    const key = dailyCardKey(date, lesson);
    const entry = this.deps.store.get(key);
    if (entry?.adage !== undefined && entry.adage !== null) return 'cached';
    if (entry !== undefined && entry.attempts >= DAILY_CARD_ATTEMPTS) return 'gave-up';
    const now = this.now();
    if (entry?.lastAttemptAt !== undefined && entry.lastAttemptAt !== null && now - entry.lastAttemptAt < DAILY_CARD_RETRY_MS) return 'later';
    const place = this.deps.tryPlace();
    if (place === null) return 'no-place';
    let lease: { release(): void } | null;
    try {
      lease = await this.deps.tryTurn(`daily-card:${key}`);
    } catch (error) {
      place();
      throw error;
    }
    if (lease === null) {
      place();
      return 'no-turn';
    }
    // The try counts from here, durably: a restart mid-try never repeats it sooner.
    const started: DailyCardEntry = {
      key,
      day: date,
      adage: null,
      phrases: [],
      attempts: (entry?.attempts ?? 0) + 1,
      lastAttemptAt: now,
      outcome: null,
    };
    try {
      this.deps.store.put(started);
    } catch (error) {
      place();
      lease.release();
      throw error;
    }
    const result = await this.write(lesson, place).finally(() => lease.release());
    const outcome = result.outcome;
    this.deps.store.put({
      ...started,
      // A usage limit is no fault of the lesson: it never uses up a try.
      attempts: outcome === 'limit' ? started.attempts - 1 : started.attempts,
      adage: result.written?.adage ?? null,
      phrases: result.written?.phrases ?? [],
      outcome,
    });
    this.log(outcome === 'written' ? 'info' : 'warn', 'Break Room card try ended', {
      day: date,
      lesson: `${lesson.chapter}/${lesson.slug}`,
      outcome,
      attempt: started.attempts,
      ...(result.detail === null ? {} : { detail: result.detail }),
    });
    return outcome;
  }

  /** One session: spawn, one prompt, the checked answer, dispose. */
  private async write(
    lesson: DailyLessonView,
    place: () => void,
  ): Promise<{ readonly written: WrittenCard | null; readonly outcome: Exclude<DailyCardOutcome, null>; readonly detail: string | null }> {
    const abort = new AbortController();
    const stop = (): void => abort.abort();
    this.stopping.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, this.deps.timeoutMs ?? DAILY_CARD_TIMEOUT_MS);
    const banned = bannedWords(lesson, this.deps.names?.() ?? []);
    const answer: { written: WrittenCard | null; refusals: number; problem: string | null } = { written: null, refusals: 0, problem: null };
    const tool = submitTool(lesson, banned, this.deps.wantPhrases, answer);
    let handle: AgentHandle | null = null;
    let verdict: { readonly ok: boolean; readonly error: string | null } = { ok: false, error: null };
    try {
      handle = await this.deps.spawn({ systemPrompt: DAILY_CARD_SYSTEM_PROMPT, tools: [], nativeTools: [tool] }, place, abort.signal);
      if (abort.signal.aborted) throw new Error('stopped while its session started');
      const ended = new Promise<{ ok: false; error: string }>((resolve) => {
        if (abort.signal.aborted) resolve({ ok: false, error: 'stopped' });
        abort.signal.addEventListener('abort', () => resolve({ ok: false, error: this.stopping.signal.aborted ? 'stopped' : 'timed out' }), { once: true });
      });
      const turn = promptWithTerminalVerdict(handle, dailyCardPrompt(lesson, this.deps.wantPhrases), { owner: 'daily-card' })
        .catch((error: unknown) => ({ ok: false, error: reasonOf(error) }));
      verdict = await Promise.race([turn, ended]);
    } catch (error) {
      verdict = { ok: false, error: reasonOf(error) };
    } finally {
      clearTimeout(timer);
      this.stopping.signal.removeEventListener('abort', stop);
      // The place went to the spawn, which owns it from then on.
      if (handle !== null) {
        await this.deps.dispose(handle).catch((error: unknown) => this.log('warn', 'Break Room card session dispose failed', { error: reasonOf(error) }));
      }
    }
    if (answer.written !== null) return { written: answer.written, outcome: 'written', detail: null };
    if (answer.refusals > 0) return { written: null, outcome: 'refused', detail: answer.problem };
    const error = verdict.error ?? 'it finished without sending the card';
    if (isRateLimitErrorText(error, this.deps.limitPatterns ?? []) || /\busage limit\b|\blimit reached\b|\bhit your (?:usage )?limit\b/iu.test(error)) {
      return { written: null, outcome: 'limit', detail: error };
    }
    return { written: null, outcome: 'failed', detail: error };
  }
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = (text.split('\n')[0] ?? '').trim();
  return line.length <= 200 ? line : `${line.slice(0, 200)}…`;
}

/** The session's one tool: the answer, checked in code. A refusal says
 * what to fix; the second ends the session. */
function submitTool(
  lesson: DailyLessonView,
  banned: ReadonlySet<string>,
  wantPhrases: boolean,
  answer: { written: WrittenCard | null; refusals: number; problem: string | null },
): NativeAgentTool {
  return {
    name: DAILY_CARD_SUBMIT_TOOL,
    description: 'Send the Break Room card: one adage that stands for the lesson, and the GIF moods. GC checks it; a refusal says what to fix.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['adage'],
      properties: {
        adage: { type: 'string', maxLength: 400 },
        phrases: { type: 'array', maxItems: GIF_PHRASES_MAX, items: { type: 'string', maxLength: 40 } },
      },
    },
    async execute(input: unknown) {
      if (answer.written !== null) return { text: 'GC already has the card. Thank you.', terminate: true };
      const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
      const phrases = wantPhrases ? record['phrases'] : undefined;
      const problem = adageProblem(record['adage'], banned) ?? phrasesProblem(phrases, banned, lesson);
      if (problem === null) {
        answer.written = {
          adage: String(record['adage']).trim(),
          phrases: Array.isArray(phrases) ? [...new Set(phrases as string[])] : [],
        };
        return { text: 'GC took the card. Thank you.', terminate: true };
      }
      answer.refusals += 1;
      answer.problem = problem;
      if (answer.refusals >= SUBMISSIONS) return { text: `GC refused it again: ${problem}. Stop here: the card keeps its own words today.`, terminate: true };
      return { text: `GC refused it: ${problem}. Send it once more, fixed.` };
    },
  };
}

/** A review turn from the gate only if one is free now: the gate calls
 * `queued` at once when the turn would wait, and the abort takes the wait
 * out of its queue, so nothing is held and no minion's turn is delayed. */
export async function reviewTurnIfFree(gate: Pick<PacingGate, 'acquireReviewTurn'>, id: string): Promise<PacingLease | null> {
  const busy = new AbortController();
  try {
    return await gate.acquireReviewTurn({ id, label: 'Break Room card', signal: busy.signal, queued: () => busy.abort() });
  } catch (error) {
    if (busy.signal.aborted) return null;
    throw error;
  }
}

/** The role the session is spawned and registered on: Perkins's pool role,
 * as Vector's isolated sessions are, never Bob's. The crew rail treats gru,
 * silas, bob and margo as one-owner roles, so a second live bob row would
 * show as a duplicate owner beside resident Bob, and the yield report would
 * count its turn as Bob's. Its runtime, model and thinking are still Bob's
 * (owner ruling 2026-12-19), passed as overrides. */
export const DAILY_CARD_SESSION_ROLE: Role = 'perkins';

/** Bob's runtime, model and thinking level, as config resolves them. */
export interface DailyCardModel {
  readonly runtimeId: RuntimeId;
  readonly model: string;
  readonly thinkingLevel: string;
}

/** The session's spawn options: isolated, in its empty folder, on Bob's
 * runtime, model and thinking. */
export function dailyCardSpawnOptions(bob: DailyCardModel, policy: IsolatedReviewPolicy, cwd: string, signal: AbortSignal): SpawnOptions {
  return { cwd, signal, isolatedReview: policy, runtimeId: bob.runtimeId, model: bob.model, thinkingLevel: bob.thinkingLevel };
}

/** The empty folder the session starts in (created owner-only). */
export function dailyCardSessionDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
