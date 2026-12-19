import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DailyCardStore, DAILY_CARD_STORE_KEEP } from '../src/lessons/daily-card-store.js';
import {
  DailyCardWriter,
  DAILY_CARD_ATTEMPTS,
  DAILY_CARD_RETRY_MS,
  DAILY_CARD_SESSION_ROLE,
  dailyCardSpawnOptions,
  reviewTurnIfFree,
  type DailyCardWriterDeps,
} from '../src/lessons/daily-card-writer.js';
import { PacingGate } from '../src/runtime/pacing.js';
import { dailyCardKey, DAILY_CARD_SUBMIT_TOOL } from '../src/lessons/daily-card.js';
import type { DailyLessonView } from '../src/lessons/daily.js';
import type { AgentHandle, IsolatedReviewPolicy } from '../src/runtime/types.js';

/**
 * The daily card's writer (src/lessons/daily-card-writer.ts) and its cache
 * (daily-card-store.ts): one isolated session per day and lesson, never a
 * wait for a place or a turn, the answer checked in code, kept durably.
 * The sessions are fakes that call the card tool as a model would.
 */

const DAY = '2026-12-19';
const LESSON: DailyLessonView = {
  chapter: 'review-lane-ops',
  chapterTitle: 'Review lane operations',
  slug: 'quota-wall-wait',
  text: 'When the Acmecloud quota wall answers 429, wait for the reset instead of retrying every minute; the retries only push the reset later.',
};
const GOOD = 'Knocking harder will not open a door that is locked until morning.';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function storeFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gc-daily-card-'));
  dirs.push(dir);
  return join(dir, 'break-room', 'cards.json');
}

/** What the fake session does with its one prompt: the tool inputs it
 * sends in order, or a failure. */
type Script =
  | { readonly send: readonly unknown[] }
  | { readonly error: string }
  | { readonly hang: true };

interface Harness {
  readonly writer: DailyCardWriter;
  readonly store: DailyCardStore;
  readonly file: string;
  readonly spawned: { policy: IsolatedReviewPolicy; prompts: string[]; replies: string[] }[];
  readonly counts: { places: number; placesBack: number; turns: number; turnsBack: number; disposed: number };
  clock: number;
}

function harness(scripts: Script[], over: Partial<DailyCardWriterDeps> = {}, file = storeFile()): Harness {
  const store = new DailyCardStore(file);
  store.load();
  const spawned: Harness['spawned'] = [];
  const counts = { places: 0, placesBack: 0, turns: 0, turnsBack: 0, disposed: 0 };
  const h: { -readonly [K in keyof Harness]: Harness[K] } = { writer: null as unknown as DailyCardWriter, store, file, spawned, counts, clock: Date.parse(`${DAY}T08:00:00Z`) };
  h.writer = new DailyCardWriter({
    store,
    lesson: () => ({ date: DAY, lesson: LESSON }),
    enabled: () => true,
    wantPhrases: true,
    names: () => ['acme-cloud'],
    tryPlace: () => {
      counts.places += 1;
      return () => { counts.placesBack += 1; };
    },
    tryTurn: async () => {
      counts.turns += 1;
      return { release: () => { counts.turnsBack += 1; } };
    },
    spawn: async (policy, place) => {
      const script = scripts.shift() ?? { error: 'no script left' };
      const session = { policy, prompts: [] as string[], replies: [] as string[] };
      spawned.push(session);
      const tool = policy.nativeTools?.[0];
      if (tool === undefined) throw new Error('no card tool');
      const handle = {
        id: `card-${spawned.length}`,
        sessionFile: '/sessions/card.jsonl',
        prompt: async () => {},
        health: () => ({ state: 'idle' }),
        promptWithVerdict: async (text: string) => {
          session.prompts.push(text);
          if ('hang' in script) return new Promise(() => {});
          if ('error' in script) return { ok: false, error: script.error };
          for (const input of script.send) {
            const reply = await tool.execute(input, new AbortController().signal);
            session.replies.push(reply.text);
            if (reply.terminate === true) break;
          }
          return { ok: true, error: null };
        },
        // The registry owns the place from here: the fake gives it back on dispose.
        dispose: () => place(),
      };
      return handle as unknown as AgentHandle;
    },
    dispose: async (handle) => {
      counts.disposed += 1;
      (handle as unknown as { dispose: () => void }).dispose();
    },
    now: () => h.clock,
    ...over,
  });
  return h;
}

describe('daily card writer', () => {
  it('writes the day\'s card once, in one isolated session with only the card tool, and keeps it', async () => {
    const h = harness([{ send: [{ adage: GOOD, phrases: ['waiting', 'sleepy'] }] }]);
    expect(h.writer.card(DAY, LESSON)?.source).toBe('code');
    expect(await h.writer.tick()).toBe('written');
    expect(await h.writer.tick()).toBe('cached');
    expect(h.spawned).toHaveLength(1);
    const [session] = h.spawned;
    expect(session?.policy.tools).toEqual([]);
    expect(session?.policy.nativeTools?.map((tool) => tool.name)).toEqual([DAILY_CARD_SUBMIT_TOOL]);
    expect(session?.prompts[0]).toContain(`> ${LESSON.text}`);
    expect(session?.replies).toEqual(['GC took the card. Thank you.']);
    expect(h.counts).toEqual({ places: 1, placesBack: 1, turns: 1, turnsBack: 1, disposed: 1 });
    expect(h.writer.card(DAY, LESSON)).toEqual({ adage: GOOD, source: 'gru', gif: ['waiting', 'sleepy'] });
    // Durable: a restart reads it back and never asks again.
    const again = harness([], {}, h.file);
    expect(await again.writer.tick()).toBe('cached');
    expect(again.spawned).toHaveLength(0);
    expect(again.writer.card(DAY, LESSON)?.adage).toBe(GOOD);
    expect(statSync(h.file).mode & 0o777).toBe(0o600);
  });

  it('refuses an answer that names the lesson\'s things, says why, and takes the fixed one', async () => {
    const h = harness([{ send: [{ adage: 'Never poke the Acmecloud wall twice in one minute.', phrases: ['waiting'] }, { adage: GOOD, phrases: ['waiting'] }] }]);
    expect(await h.writer.tick()).toBe('written');
    expect(h.spawned[0]?.replies[0]).toMatch(/^GC refused it: “Acmecloud” .*Send it once more, fixed\.$/u);
    expect(h.writer.card(DAY, LESSON)?.adage).toBe(GOOD);
  });

  it('after two refusals the card keeps its fallback; a failed lesson is tried an hour later, three times at most', async () => {
    const bad = { adage: 'Wait for 429 to pass.' };
    const h = harness([{ send: [bad, bad] }, { error: 'socket hang up' }, { send: [bad, bad] }]);
    expect(await h.writer.tick()).toBe('refused');
    expect(h.writer.card(DAY, LESSON)?.source).toBe('code');
    expect(await h.writer.tick()).toBe('later');
    h.clock += DAILY_CARD_RETRY_MS;
    expect(await h.writer.tick()).toBe('failed');
    h.clock += DAILY_CARD_RETRY_MS;
    expect(await h.writer.tick()).toBe('refused');
    h.clock += DAILY_CARD_RETRY_MS;
    expect(await h.writer.tick()).toBe('gave-up');
    expect(h.spawned).toHaveLength(DAILY_CARD_ATTEMPTS);
    expect(h.store.get(dailyCardKey(DAY, LESSON))?.attempts).toBe(DAILY_CARD_ATTEMPTS);
    expect(h.counts.placesBack).toBe(h.counts.places);
    expect(h.counts.turnsBack).toBe(h.counts.turns);
  });

  it('never waits: no free place or turn means no session and nothing held, and the next check tries again', async () => {
    let placeFree = false;
    let turnFree = false;
    const h = harness([{ send: [{ adage: GOOD }] }], {
      tryPlace: () => (placeFree ? () => { h.counts.placesBack += 1; } : null),
      tryTurn: async () => (turnFree ? { release: () => { h.counts.turnsBack += 1; } } : null),
    });
    expect(await h.writer.tick()).toBe('no-place');
    placeFree = true;
    expect(await h.writer.tick()).toBe('no-turn');
    expect(h.counts.placesBack).toBe(1);
    expect(h.store.get(dailyCardKey(DAY, LESSON))).toBeUndefined();
    turnFree = true;
    expect(await h.writer.tick()).toBe('written');
    expect(h.spawned).toHaveLength(1);
  });

  it('asks for GIF moods only when a GIPHY key is set, and makes no call at all when it is off', async () => {
    const noKey = harness([{ send: [{ adage: GOOD, phrases: ['waiting'] }] }], { wantPhrases: false });
    expect(await noKey.writer.tick()).toBe('written');
    expect(noKey.spawned[0]?.prompts[0]).toContain('- phrases: an empty list.');
    expect(noKey.writer.card(DAY, LESSON)).toEqual({ adage: GOOD, source: 'gru', gif: [] });
    expect(noKey.store.get(dailyCardKey(DAY, LESSON))?.phrases).toEqual([]);
    let on = false;
    const off = harness([{ send: [{ adage: GOOD }] }], { enabled: () => on }, noKey.file);
    expect(await off.writer.tick()).toBe('off');
    expect(off.spawned).toHaveLength(0);
    expect(off.writer.card(DAY, LESSON)?.source).toBe('code');
    on = true;
    expect(off.writer.card(DAY, LESSON)?.source).toBe('gru');
  });

  it('a usage limit does not use up a try; a session that never answers is ended at the timeout', async () => {
    const limited = harness([{ error: 'You have hit your usage limit · resets 6pm' }]);
    expect(await limited.writer.tick()).toBe('limit');
    expect(limited.store.get(dailyCardKey(DAY, LESSON))?.attempts).toBe(0);
    const hung = harness([{ hang: true }], { timeoutMs: 20 });
    expect(await hung.writer.tick()).toBe('failed');
    expect(hung.counts.disposed).toBe(1);
    expect(hung.store.get(dailyCardKey(DAY, LESSON))).toMatchObject({ attempts: 1, outcome: 'failed', adage: null });
  });

  it('a check runs alone, and a try cut off by a restart counts and waits its hour', async () => {
    const h = harness([{ hang: true }], { timeoutMs: 60_000 });
    const first = h.writer.tick();
    expect(await h.writer.tick()).toBe('busy');
    await h.writer.stop();
    expect(await first).toBe('failed');
    const file = h.file;
    // A process that died mid-try leaves the try's start behind.
    const key = dailyCardKey(DAY, LESSON);
    writeFileSync(file, JSON.stringify({ version: 1, entries: [{ key, day: DAY, adage: null, phrases: [], attempts: 2, lastAttemptAt: h.clock, outcome: null }] }));
    const after = harness([{ send: [{ adage: GOOD }] }], {}, file);
    after.clock = h.clock;
    expect(await after.writer.tick()).toBe('later');
    after.clock += DAILY_CARD_RETRY_MS;
    expect(await after.writer.tick()).toBe('written');
    expect(after.store.get(key)?.attempts).toBe(3);
  });
});

describe('daily card review turn', () => {
  it('takes a review turn only when one is free now, and leaves no wait in the gate\'s queue', async () => {
    const events: string[] = [];
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 1, record: (event) => events.push(event.kind) });
    const first = await reviewTurnIfFree(gate, 'daily-card:one');
    expect(first).not.toBeNull();
    expect(await reviewTurnIfFree(gate, 'daily-card:two')).toBeNull();
    expect(gate.view().review.queued).toEqual([]);
    expect(events).toEqual(['pacing.admitted', 'pacing.queued', 'pacing.wait-cancelled']);
    first?.release();
    const again = await reviewTurnIfFree(gate, 'daily-card:three');
    expect(again).not.toBeNull();
    again?.release();
  });
});

describe('daily card session registration', () => {
  it('runs on Bob\'s runtime, model and thinking, registered on Perkins\'s pool role, never as a second Bob', () => {
    // The crew rail treats gru, silas, bob and margo as one-owner roles: a
    // second live bob row would be shown as a duplicate owner beside
    // resident Bob, and the yield report would count its turn as Bob's.
    expect(DAILY_CARD_SESSION_ROLE).toBe('perkins');
    const policy = { systemPrompt: 'p', tools: [], nativeTools: [] };
    const signal = new AbortController().signal;
    expect(dailyCardSpawnOptions({ runtimeId: 'pi', model: 'provider/bob-model', thinkingLevel: 'low' }, policy, '/empty', signal)).toEqual({
      cwd: '/empty', signal, isolatedReview: policy, runtimeId: 'pi', model: 'provider/bob-model', thinkingLevel: 'low',
    });
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toContain("const bobRuntime = registry.runtimeIdFor('bob');");
    expect(main).toContain("const bobPolicy = resolveSpawnPolicy(config, bobRuntime, 'bob');");
    expect(main).toContain('registry.spawnWithResident(DAILY_CARD_SESSION_ROLE, dailyCardSpawnOptions(');
    expect(main).toContain("ledger.registerAgent({ id: handle.id, role: DAILY_CARD_SESSION_ROLE, label: 'daily card',");
    expect(main).not.toContain("spawnWithResident('bob'");
  });
});

describe('daily card store', () => {
  it('an unreadable file is named and starts empty; the store keeps the last entries only', () => {
    const file = storeFile();
    const warnings: string[] = [];
    const seed = new DailyCardStore(file);
    seed.put({ key: 'k0', day: DAY, adage: null, phrases: [], attempts: 0, lastAttemptAt: null, outcome: null });
    writeFileSync(file, '{ not json');
    const broken = new DailyCardStore(file, (_level, msg) => warnings.push(msg));
    broken.load();
    expect(warnings).toEqual(['Break Room card cache unreadable — starting empty; the next card replaces it']);
    expect(broken.get('k0')).toBeUndefined();
    for (let index = 0; index < DAILY_CARD_STORE_KEEP + 3; index += 1) {
      broken.put({ key: `k${index}`, day: DAY, adage: GOOD, phrases: [], attempts: 1, lastAttemptAt: index, outcome: 'written' });
    }
    const reread = new DailyCardStore(file);
    reread.load();
    expect(reread.get('k2')).toBeUndefined();
    expect(reread.get('k3')?.adage).toBe(GOOD);
    expect((JSON.parse(readFileSync(file, 'utf8')) as { entries: unknown[] }).entries).toHaveLength(DAILY_CARD_STORE_KEEP);
  });
});
