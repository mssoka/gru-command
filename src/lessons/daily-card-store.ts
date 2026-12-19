/**
 * The daily card's durable cache (daily-card.ts): one entry per UTC day and
 * lesson (`dailyCardKey`), kept in `<dataDir>/break-room/cards.json`, so a
 * restart never pays for a card again and never tries a failing lesson
 * more often than the writer allows. The last 14 entries are kept.
 *
 * The file holds only GC's own words (the adage and the moods), never
 * anything from GIPHY. Written atomically (a temporary file renamed into
 * place), owner-only. A file that cannot be read is named in the log and
 * replaced by the next write; until then every lesson starts afresh.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { LogLevel } from '../logger.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export const DAILY_CARD_STORE_VERSION = 1;
export const DAILY_CARD_STORE_KEEP = 14;

/** How the last try for a lesson ended: `written` (the adage is here),
 * `refused` (GC refused both answers), `failed` (an error or timeout),
 * `limit` (a usage limit); null while a try is under way or was cut off by
 * a restart. */
export type DailyCardOutcome = 'written' | 'refused' | 'failed' | 'limit' | null;

export interface DailyCardEntry {
  readonly key: string;
  readonly day: string;
  /** The written adage; null until one is. */
  readonly adage: string | null;
  readonly phrases: readonly string[];
  /** Tries so far, each counted when it starts (so a restart mid-try
   * counts it). */
  readonly attempts: number;
  /** When the last try started (ms since the epoch), or null. */
  readonly lastAttemptAt: number | null;
  readonly outcome: DailyCardOutcome;
}

const OUTCOMES: readonly DailyCardOutcome[] = ['written', 'refused', 'failed', 'limit', null];

function isEntry(value: unknown): value is DailyCardEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry['key'] === 'string' && entry['key'] !== '' &&
    typeof entry['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(entry['day']) &&
    (entry['adage'] === null || typeof entry['adage'] === 'string') &&
    Array.isArray(entry['phrases']) && entry['phrases'].every((phrase) => typeof phrase === 'string') &&
    Number.isSafeInteger(entry['attempts']) && (entry['attempts'] as number) >= 0 &&
    (entry['lastAttemptAt'] === null || Number.isSafeInteger(entry['lastAttemptAt'])) &&
    OUTCOMES.includes(entry['outcome'] as DailyCardOutcome);
}

export class DailyCardStore {
  private readonly file: string;
  private readonly log: Log;
  private entries: DailyCardEntry[] = [];

  constructor(file: string, log: Log = () => {}) {
    this.file = file;
    this.log = log;
  }

  /** Read the file once at start. A missing file is an empty cache. */
  load(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
      if (record['version'] !== DAILY_CARD_STORE_VERSION || !Array.isArray(record['entries'])) {
        throw new Error(`expected {"version": ${DAILY_CARD_STORE_VERSION}, "entries": [...]}`);
      }
      const entries = record['entries'].filter(isEntry);
      const dropped = record['entries'].length - entries.length;
      if (dropped > 0) this.log('warn', 'Break Room card cache: entries dropped as unreadable', { file: this.file, dropped });
      this.entries = entries.slice(-DAILY_CARD_STORE_KEEP);
    } catch (error) {
      this.log('warn', 'Break Room card cache unreadable — starting empty; the next card replaces it', {
        file: this.file,
        error: error instanceof Error ? error.message : String(error),
      });
      this.entries = [];
    }
  }

  get(key: string): DailyCardEntry | undefined {
    return this.entries.find((entry) => entry.key === key);
  }

  /** Keep `entry` (replacing one with its key) and write the file. Throws
   * when the file cannot be written; the entry is kept in memory anyway. */
  put(entry: DailyCardEntry): void {
    this.entries = [...this.entries.filter((candidate) => candidate.key !== entry.key), entry].slice(-DAILY_CARD_STORE_KEEP);
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const staging = `${this.file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(staging, `${JSON.stringify({ version: DAILY_CARD_STORE_VERSION, entries: this.entries }, null, 2)}\n`, { mode: 0o600 });
      chmodSync(staging, 0o600);
      renameSync(staging, this.file);
    } catch (error) {
      rmSync(staging, { force: true });
      throw new Error(`could not write the Break Room card cache ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
