import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LogLevel } from '../logger.js';
import {
  applyMigrationRetention,
  copyLedgerBeforeMigration,
  insertMigrationRecord,
  LedgerMigrationError,
  MIGRATION_COMPLETED_EVENT,
  MIGRATION_COPY_SETTING,
  MIGRATION_STARTED_EVENT,
  planMigrationRetention,
  readLastCompletedRun,
  readOpenMigrationRun,
  replaceSameVersionCopies,
  type MigrationCopy,
  type MigrationCopyPorts,
  type MigrationCopyPrune,
  type MigrationRetentionPlan,
} from './migration-copy.js';
import { RESET_LOCK_FILE } from './reset-lock.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * One forward-only migration. `id` numbers are contiguous from 1 — a gap
 * fails the runner (a missing step in history is a bug, not a skip).
 */
export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly sql: string;
  /**
   * SQLite's standard table-rebuild procedure (create-new, copy, drop,
   * rename) cannot satisfy an immediate FK while a dependent table still
   * references the old table's rows. `foreign_keys` cannot be toggled
   * inside a transaction, so the runner turns it off around this
   * migration's transaction and runs `PRAGMA foreign_key_check` BEFORE
   * COMMIT — a violation rolls the whole migration back loudly, so the
   * window can never commit a broken graph. Set only for migrations that
   * rebuild a table other tables reference.
   */
  readonly foreignKeysOff?: true;
}

/** Thrown when the ledger is opened while `gru reset` runs on its
 * data directory (#427 PR 2b): the service does not start under a reset. */
export class ResetRunningError extends Error {
  constructor(file: string, cause: unknown) {
    super(`gru reset is running on this data directory (it holds ${file}): start the service once it has ended`, { cause });
    this.name = 'ResetRunningError';
  }
}

/** Refuse to open the ledger while a reset holds its lock file; a lock file
 * that cannot be read is refused by name too (delete it when no reset runs). */
function refuseUnderReset(dataDir: string): void {
  const file = join(dataDir, RESET_LOCK_FILE);
  if (!existsSync(file)) return;
  let probe: DatabaseSync | null = null;
  try {
    probe = new DatabaseSync(file, { timeout: 0 });
    probe.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (error) {
    const code = (error as { readonly errcode?: unknown }).errcode;
    // SQLITE_BUSY and SQLITE_LOCKED: reset holds it.
    if (code === 5 || code === 6) throw new ResetRunningError(file, error);
    throw new Error(`the reset lock ${file} cannot be read (${(error as Error).message}); if no gru reset is running, delete it and start the service again`, { cause: error });
  } finally {
    try { probe?.close(); } catch { /* the probe's own error is the one to report */ }
  }
}

/** What an open that migrated an existing ledger copied first, and which
 * copies it then removed (src/ledger/migration-copy.ts). */
export interface LedgerMigrationCopyReport extends MigrationCopy {
  /** Older copies of the same schema version, replaced once this copy was read back. */
  readonly replaced: MigrationCopyPrune;
  /** The copy the completed update keeps for the build that ran before it, and the previous update's. */
  readonly kept: readonly string[];
  /** Retention's removals once the update completed. */
  readonly prune: MigrationCopyPrune;
}

/**
 * SQLite ledger storage (EPICS E6 story 1): the durable operational record
 * in the instance data dir (`<data_dir>/ledger/ledger.db`). WAL mode so
 * board reads stay cheap while events append; `node:sqlite` keeps clean
 * clones free of native compile steps.
 */
export class LedgerDb {
  readonly dbPath: string;
  /** The copy this open took before migrating, with the copies it then
   * removed; null when it migrated nothing, the ledger was new, or the copy
   * is turned off. */
  readonly migrationCopy: LedgerMigrationCopyReport | null;
  private readonly db: DatabaseSync;
  private readonly log: Log;
  /** Set once `dispose()` runs — every later statement use throws loudly. */
  private disposed = false;

  constructor(
    dataDir: string,
    opts: {
      log?: Log;
      migrations?: readonly Migration[];
      /** `[ledger] copy_before_migration`: on unless false, so a caller
       * that does not pass it gets the copy. */
      copyBeforeMigration?: boolean;
      /** Test seams for the copy's clock and free-space read. */
      copyPorts?: Partial<MigrationCopyPorts>;
    } = {},
  ) {
    this.log = opts.log ?? (() => {});
    refuseUnderReset(dataDir);
    const dir = join(dataDir, 'ledger');
    // The ledger carries operational history — owner-only like the rest of
    // the instance data dir.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dbPath = join(dir, 'ledger.db');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    try {
      this.migrationCopy = this.migrate(opts.migrations ?? MIGRATIONS, {
        copy: opts.copyBeforeMigration !== false,
        ...(opts.copyPorts === undefined ? {} : { ports: opts.copyPorts }),
      });
    } catch (error) {
      // A failed boot must not leak the handle: whatever committed before
      // the failure stays durable in the file, the connection closes.
      this.db.close();
      this.disposed = true;
      throw error;
    }
  }

  /** Raw handle for the API layer's prepared statements. */
  get handle(): DatabaseSync {
    if (this.disposed) throw new Error('ledger db disposed');
    return this.db;
  }

  private migrate(
    migrations: readonly Migration[],
    copyPolicy: { readonly copy: boolean; readonly ports?: Partial<MigrationCopyPorts> },
  ): LedgerMigrationCopyReport | null {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         id INTEGER PRIMARY KEY,
         name TEXT NOT NULL,
         applied_at TEXT NOT NULL
       )`,
    );
    const applied = new Map<number, string>(
      (
        this.db
          .prepare('SELECT id, name FROM schema_migrations ORDER BY id')
          .all() as { id: number; name: string }[]
      ).map((row) => [row.id, row.name]),
    );

    // Guard 1: every applied version must still exist in code — an unknown
    // version means this binary is OLDER than the database; running on
    // would risk writing rows a missing migration shaped. A recorded NAME
    // that differs from code means the id was renamed or reused AFTER it
    // was applied: continuing would silently skip the renamed SQL (or die
    // on a duplicate column), so refuse with the mismatch named.
    for (const [id, name] of applied) {
      const coded = migrations.find((m) => m.id === id);
      if (coded === undefined) {
        throw new Error(
          `ledger schema version ${id} is applied but unknown to this build — ` +
            'refusing to run an older binary against a newer ledger',
        );
      }
      if (coded.name !== name) {
        throw new Error(
          `ledger migration ${id} was applied as "${name}" but this build defines ` +
            `"${coded.name}" — refusing to run with a renamed migration`,
        );
      }
    }
    // Guard 2: numbering must be contiguous from 1 — a gap is a lost step.
    const ids = migrations.map((m) => m.id).sort((a, b) => a - b);
    ids.forEach((id, index) => {
      if (id !== index + 1) {
        throw new Error(`ledger migrations are not contiguous from 1 (entry ${index + 1} has id ${id})`);
      }
    });

    // Copy first (docs/LEDGER.md, "Copy before a migration"): an existing
    // ledger with a migration pending is copied before the first one runs,
    // because the build it came from refuses it once migrated. A new ledger
    // (nothing applied yet) has nothing to go back to. A copy that cannot be
    // made throws here, before anything is migrated.
    const ordered = [...migrations].sort((a, b) => a.id - b.id);
    const pending = ordered.filter((m) => !applied.has(m.id));
    const existing = applied.size > 0 && pending.length > 0;
    const fromVersion = applied.size > 0 ? Math.max(...applied.keys()) : 0;
    const toVersion = Math.max(...ids);
    // The update this start belongs to: one already started by an earlier
    // start that committed part of it, or a new one starting here.
    const completed = existing ? readLastCompletedRun(this.db) : null;
    const run = existing ? readOpenMigrationRun(this.db, completed) : null;
    let copy: MigrationCopy | null = null;
    let replaced: MigrationCopyPrune = { removed: [], failed: [] };
    if (existing && copyPolicy.copy) {
      copy = copyLedgerBeforeMigration(this.db, {
        ledgerPath: this.dbPath,
        fromVersion,
        toVersion,
        applied: applied.size,
        run,
        previous: completed,
        ...(copyPolicy.ports === undefined ? {} : { ports: copyPolicy.ports }),
      });
      this.log('info', 'ledger copied before migration', {
        copy: copy.path,
        from_version: copy.fromVersion,
        to_version: copy.toVersion,
        bytes: copy.bytes,
        duration_ms: copy.durationMs,
      });
      // A later snapshot of the same schema replaces the earlier ones, so a
      // migration that fails at every start keeps one copy per version.
      replaced = replaceSameVersionCopies(this.dbPath, copy, [run?.copy ?? null, completed?.copy ?? null]);
      this.logRemovals(replaced, 'older ledger copies of the same schema version removed');
    } else if (existing) {
      this.log('warn', 'ledger migrating without a copy', {
        from_version: fromVersion,
        to_version: toVersion,
        setting: MIGRATION_COPY_SETTING,
        note: 'the previous build refuses the migrated ledger; going back needs a copy made by hand',
      });
    }
    // What the build that ran before this update opens once it is migrated.
    const previousBuildOpens = run !== null ? run.copy : (copy?.path ?? null);
    let retention: MigrationRetentionPlan | null = null;

    let ran = 0;
    const last = pending.at(-1);
    // Apply in ID order regardless of array order — contiguity alone does
    // not pin application order (an out-of-order array must not reorder
    // history).
    for (const migration of pending) {
      this.log('info', 'ledger migration applying', { id: migration.id, name: migration.name });
      // foreign_keys is a no-op mid-transaction: the rebuild flag must be
      // applied BEFORE BEGIN and restored after COMMIT/ROLLBACK.
      const foreignKeysOff = migration.foreignKeysOff === true;
      if (foreignKeysOff) this.db.exec('PRAGMA foreign_keys = OFF');
      try {
        this.db.exec('BEGIN');
        try {
          this.db.exec(migration.sql);
          if (foreignKeysOff) {
            const violations = this.db.prepare('PRAGMA foreign_key_check').all();
            if (violations.length > 0) {
              throw new Error(
                `migration left ${violations.length} foreign-key violation(s) — refusing to commit a broken graph`,
              );
            }
          }
          const at = new Date();
          this.db
            .prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)')
            .run(migration.id, migration.name, at.toISOString());
          // The update's records commit with its migrations: started with
          // the first one an update commits, completed with its last.
          if (existing && ran === 0 && run === null) {
            insertMigrationRecord(this.db, MIGRATION_STARTED_EVENT, { copy: copy?.path ?? null, from_version: fromVersion, to_version: toVersion }, at);
          }
          if (existing && migration === last) {
            retention = copy === null ? null : planMigrationRetention(this.dbPath, [previousBuildOpens, completed?.copy ?? null]);
            insertMigrationRecord(this.db, MIGRATION_COMPLETED_EVENT, {
              copy: previousBuildOpens,
              previous_copy: completed?.copy ?? null,
              from_version: run?.fromVersion ?? fromVersion,
              to_version: toVersion,
              start_copy: copy?.path ?? null,
              kept: retention?.keep ?? [],
              to_remove: retention?.remove.map((entry) => entry.file) ?? [],
            }, at);
          }
          this.db.exec('COMMIT');
          ran += 1;
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
      } catch (error) {
        throw new LedgerMigrationError({ migration, cause: error, copy: copy?.path ?? null, previousBuildOpens });
      } finally {
        if (foreignKeysOff) this.db.exec('PRAGMA foreign_keys = ON');
      }
    }
    if (ran === 0) {
      this.log('info', 'ledger schema up to date', {
        migrations: migrations.length,
        applied: applied.size,
      });
    }
    if (copy === null) return null;
    // Retention once the update completed: the copy for the build that ran
    // before it and the previous update's stay, every other copy goes.
    const plan: MigrationRetentionPlan = retention ?? { keep: [], remove: [] };
    const prune = applyMigrationRetention(plan);
    this.logRemovals(prune, 'older ledger copies removed');
    return { ...copy, replaced, kept: plan.keep, prune };
  }

  private logRemovals(prune: MigrationCopyPrune, msg: string): void {
    if (prune.removed.length > 0) this.log('info', msg, { removed: prune.removed });
    for (const failure of prune.failed) {
      this.log('warn', 'an older ledger copy could not be removed', { file: failure.file, error: failure.error });
    }
  }

  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.db.close();
  }
}

/**
 * Schema v1 (E6): jobs, review rounds (with per-lens state), agents, and
 * the append-only events table that feeds the board.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: 'e6-initial-schema',
    sql: `
      CREATE TABLE jobs (
        id          TEXT PRIMARY KEY,
        repo        TEXT NOT NULL,
        title       TEXT NOT NULL,
        status      TEXT NOT NULL,
        base_branch TEXT,
        pr_url      TEXT,
        note        TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX idx_jobs_repo ON jobs(repo);

      CREATE TABLE rounds (
        id         TEXT PRIMARY KEY,
        job_id     TEXT NOT NULL REFERENCES jobs(id),
        seq        INTEGER NOT NULL,
        status     TEXT NOT NULL,
        target_ref TEXT,
        verdict    TEXT,
        lenses     TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (job_id, seq)
      );
      CREATE INDEX idx_rounds_job ON rounds(job_id);

      CREATE TABLE agents (
        id            TEXT PRIMARY KEY,
        role          TEXT NOT NULL,
        label         TEXT,
        job_id        TEXT REFERENCES jobs(id),
        round_id      TEXT REFERENCES rounds(id),
        state         TEXT NOT NULL,
        last_activity TEXT,
        session_file  TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX idx_agents_job ON agents(job_id);
      CREATE INDEX idx_agents_round ON agents(round_id);

      CREATE TABLE lens_states (
        round_id  TEXT NOT NULL REFERENCES rounds(id),
        lens      TEXT NOT NULL,
        state     TEXT NOT NULL,
        agent_id  TEXT,
        note      TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (round_id, lens)
      );

      CREATE TABLE events (
        seq      INTEGER PRIMARY KEY AUTOINCREMENT,
        ts       TEXT NOT NULL,
        kind     TEXT NOT NULL,
        agent_id TEXT,
        job_id   TEXT,
        round_id TEXT,
        lens     TEXT,
        payload  TEXT NOT NULL
      );
      CREATE INDEX idx_events_kind ON events(kind);
      CREATE INDEX idx_events_job ON events(job_id);
      CREATE INDEX idx_events_round ON events(round_id);
      CREATE INDEX idx_events_agent ON events(agent_id);
    `,
  },
  {
    id: 2,
    name: 'e6-lens-agent-index',
    sql: 'CREATE INDEX idx_lens_agent ON lens_states(agent_id);',
  },
  {
    id: 3,
    name: 'e7-notifications',
    sql: `
      CREATE TABLE notifications (
        id         TEXT PRIMARY KEY,
        ts         TEXT NOT NULL,
        kind       TEXT NOT NULL,
        routing    TEXT NOT NULL,
        severity   TEXT NOT NULL,
        title      TEXT NOT NULL,
        detail     TEXT,
        agent_id   TEXT,
        shown_at   TEXT,
        shown_by   TEXT,
        acked_at   TEXT,
        acked_by   TEXT
      );
      CREATE INDEX idx_notifications_ts ON notifications(ts);
      CREATE INDEX idx_notifications_agent ON notifications(agent_id);
    `,
  },
  {
    id: 4,
    name: 'e8-job-briefing',
    sql: `ALTER TABLE jobs ADD COLUMN briefing TEXT;`,
  },
  {
    id: 5,
    name: 'e8-worktree-registry',
    sql: `
      CREATE TABLE worktrees (
        id         TEXT PRIMARY KEY,
        kind       TEXT NOT NULL CHECK (kind IN ('job','review')),
        repo_path  TEXT NOT NULL,
        repo_name  TEXT NOT NULL,
        path       TEXT NOT NULL UNIQUE,
        branch     TEXT,
        sha        TEXT NOT NULL,
        job_id     TEXT REFERENCES jobs(id),
        round_id   TEXT REFERENCES rounds(id),
        status     TEXT NOT NULL CHECK (status IN ('active','paused','swept')),
        note       TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_worktrees_job ON worktrees(job_id);
      CREATE INDEX idx_worktrees_round ON worktrees(round_id);
      CREATE INDEX idx_worktrees_status ON worktrees(status);
    `,
  },
  {
    id: 6,
    name: 'e8-worktree-processes',
    sql: `
      CREATE TABLE worktree_processes (
        worktree_id TEXT NOT NULL REFERENCES worktrees(id),
        pid         INTEGER NOT NULL,
        command     TEXT NOT NULL,
        evidence    TEXT NOT NULL CHECK (evidence IN ('argv','cwd','registry')),
        state       TEXT NOT NULL CHECK (state IN ('live','killed')),
        first_seen  TEXT NOT NULL,
        last_seen   TEXT NOT NULL,
        PRIMARY KEY (worktree_id, pid)
      );
      CREATE INDEX idx_worktree_processes_wt ON worktree_processes(worktree_id);
    `,
  },
  {
    id: 7,
    name: 'jev-notification-resolution',
    sql: `
      ALTER TABLE notifications ADD COLUMN resolved_at TEXT;
      ALTER TABLE notifications ADD COLUMN resolved_by TEXT;
      CREATE INDEX idx_notifications_kind_active
        ON notifications(kind, resolved_at, acked_at);
    `,
  },
  {
    // Restart-safe re-brief requests: the marker is persisted BEFORE a
    // worker is spawned and clears only when its guarded ledger event
    // lands, so a service restart mid-turn cannot silence the lane.
    id: 8,
    name: 'silas-pending-rebriefs',
    sql: `
      CREATE TABLE pending_rebriefs (
        id           TEXT PRIMARY KEY,
        job_id       TEXT NOT NULL REFERENCES jobs(id),
        kind         TEXT NOT NULL CHECK (kind IN ('silas.rebrief','job.delivered')),
        payload      TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        baseline_seq INTEGER NOT NULL,
        agent_id     TEXT,
        session_file TEXT,
        requested_at TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        UNIQUE (job_id, kind)
      );
      CREATE INDEX idx_pending_rebriefs_job ON pending_rebriefs(job_id);
    `,
  },
  {
    // Worktree base provenance (owner incident 2026-09-23): a lane's base
    // sha is only trustworthy when its SOURCE is recorded. 'origin' = the
    // freshly-fetched origin default-branch tip; 'local-head-fallback' =
    // the declared degraded path (the fetch failed, the lane may be stale,
    // and the FYI must be visible). Rows written before this migration
    // keep NULL — a legacy lane's provenance is genuinely unknown.
    id: 9,
    name: 'worktree-base-source',
    sql: `
      ALTER TABLE worktrees ADD COLUMN base_source TEXT
        CHECK (base_source IN ('origin','local-head-fallback'));
    `,
  },
  {
    // Provider-recovery sensor (owner-approved 2026-09-28): durable
    // provider-wait state, per-route probe cadence/budget, and the
    // restart-safe pending recovery delivery marker. Explicit waits only —
    // never inferred from generic blocked status or backlog membership.
    id: 10,
    name: 'provider-recovery-waits',
    sql: `
      CREATE TABLE provider_waits (
        id                      TEXT PRIMARY KEY,
        route_key               TEXT NOT NULL,
        provider                TEXT NOT NULL,
        model                   TEXT NOT NULL,
        endpoint                TEXT NOT NULL,
        credential_fingerprint  TEXT NOT NULL,
        waiter_kind             TEXT NOT NULL CHECK (waiter_kind IN ('job-minion','silas-slot')),
        job_id                  TEXT REFERENCES jobs(id),
        agent_id                TEXT,
        slot_id                 TEXT,
        session_file            TEXT,
        continuation            TEXT,
        job_status_at_establishment TEXT,
        lineage_key             TEXT,
        recovery_batch_id       TEXT,
        incident_id             TEXT NOT NULL,
        incident_generation     INTEGER NOT NULL,
        status                  TEXT NOT NULL CHECK (status IN ('waiting','recovered-pending','claimed','cancelled','superseded')),
        reason_class            TEXT NOT NULL,
        created_at              TEXT NOT NULL,
        updated_at              TEXT NOT NULL
      );
      CREATE INDEX idx_provider_waits_route ON provider_waits(route_key, status);
      CREATE INDEX idx_provider_waits_job ON provider_waits(job_id);
      CREATE INDEX idx_provider_waits_agent ON provider_waits(agent_id);

      CREATE TABLE provider_routes (
        route_key                  TEXT PRIMARY KEY,
        provider                   TEXT NOT NULL,
        model                      TEXT NOT NULL,
        endpoint                   TEXT NOT NULL,
        credential_fingerprint     TEXT NOT NULL,
        incident_seq               INTEGER NOT NULL,
        window_start               TEXT NOT NULL,
        attempts_in_window         INTEGER NOT NULL,
        next_check_at              TEXT NOT NULL,
        last_attempt_at            TEXT,
        last_result                TEXT,
        consecutive_probe_failures INTEGER NOT NULL,
        false_recovery_count       INTEGER NOT NULL,
        suspended_until            TEXT,
        updated_at                 TEXT NOT NULL
      );

      CREATE TABLE pending_provider_recovery (
        id                   TEXT PRIMARY KEY,
        route_key            TEXT NOT NULL,
        incident_generation  INTEGER NOT NULL,
        evidence             TEXT NOT NULL,
        created_at           TEXT NOT NULL,
        updated_at           TEXT NOT NULL,
        UNIQUE (route_key, incident_generation)
      );
      CREATE INDEX idx_pending_provider_recovery_route ON pending_provider_recovery(route_key);

      -- Durable PRE-I/O probe reservation (r1 #5): a row exists while a
      -- check is in flight or was interrupted mid-flight; its presence
      -- means the attempt was CHARGED (budget + cadence advanced BEFORE
      -- the network I/O), so a crash can never refund it or issue an
      -- immediate duplicate.
      CREATE TABLE provider_probe_reservations (
        route_key    TEXT PRIMARY KEY,
        reserved_at  TEXT NOT NULL,
        expires_at   TEXT NOT NULL,
        outcome      TEXT NOT NULL CHECK (outcome IN ('reserved','spent-unknown'))
      );
    `,
  },
  {
    // Durable follow-through obligations (blocked-heist follow-through,
    // phase 2 — ledger foundation only; no scheduling/execution).
    //
    // LANDING COLLISION RESOLVED (chief ruling 2026-09-28 protocol): main
    // landed migration 9 (worktree-base-source, PR #69) while these
    // never-applied migrations sat unshipped on this branch. They were
    // renumbered 9->10 and 10->11 there, then 10->11, 11->12, 12->13
    // when owner-merged main landed provider-recovery-waits as id 10 —
    // renumbering ONLY never-applied migrations, no hole, no imported
    // schema — and the final head must be reverified/reviewed after
    // integration. Once applied on any
    // database, this build refuses unknown/gapped versions — roll-forward
    // is the only compatible direction (no old-binary compatibility
    // claim, no live schema action).
    //
    // Identity: (job_id, logical_step, incident_key) — stable across
    // duplicate observations; distinct incidents coexist. The partial
    // unique index enforces ONE ACTIVE incarnation per tuple (settled/
    // closed rows are history; a recurrence mints `id#n`); the table-level
    // UNIQUE of the first draft would have rejected every recurrence.
    // `generation` is the job's blocked-generation at creation: only a
    // NEW distinct incident advances it; duplicates never invalidate live
    // work. `plan_revision` bumps ONLY when a duplicate observation
    // changes the plan (next action / authority / wake condition) — the
    // fence that retires claims derived from the older plan.
    // Discriminated unions persist as JSON in TEXT columns, validated in
    // src/ledger/obligations.ts (types are the authority, never prose).
    // `claim_log` keeps the full identity of every prior claim (never a
    // bare counter): expiry alone transfers nothing — the reconciliation
    // path records positive disposition proof there. `receipt_correlation`
    // binds an armed receipt expectation to the delegated phase's actual
    // identity, so a later unrelated event of the same kind cannot
    // satisfy an older expectation.
    id: 11,
    name: 'job-obligations-and-directive-requests',
    sql: `
      CREATE TABLE job_obligations (
        id               TEXT PRIMARY KEY,
        job_id           TEXT NOT NULL REFERENCES jobs(id),
        logical_step     TEXT NOT NULL,
        incident_key     TEXT NOT NULL,
        generation       INTEGER NOT NULL,
        description      TEXT,
        category         TEXT NOT NULL,
        next_action      TEXT NOT NULL,
        wake_condition   TEXT NOT NULL,
        authority        TEXT,
        firing_rule      TEXT NOT NULL,
        state            TEXT NOT NULL,
        settlement       TEXT,
        due_at           TEXT,
        receipt_kind     TEXT,
        deadline_at      TEXT,
        receipt_correlation TEXT,
        recorded_receipts TEXT NOT NULL DEFAULT '[]',
        observations     INTEGER NOT NULL DEFAULT 1,
        plan_revision    INTEGER NOT NULL DEFAULT 0,
        first_origin_seq INTEGER NOT NULL,
        last_origin_seq  INTEGER NOT NULL,
        superseded_by    TEXT,
        claim            TEXT,
        claim_log        TEXT NOT NULL DEFAULT '[]',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_job_obligations_active_tuple
        ON job_obligations(job_id, logical_step, incident_key)
        WHERE state IN ('open', 'waiting', 'suspended');
      CREATE INDEX idx_job_obligations_job ON job_obligations(job_id);
      CREATE INDEX idx_job_obligations_state ON job_obligations(state);

      CREATE TABLE pending_directives (
        request_id    TEXT PRIMARY KEY,
        job_id        TEXT NOT NULL REFERENCES jobs(id),
        payload       TEXT NOT NULL,
        payload_hash  TEXT NOT NULL,
        state         TEXT NOT NULL,
        baseline_seq  INTEGER NOT NULL,
        claim         TEXT,
        admission_seq INTEGER,
        admission_minion TEXT,
        delivery_seq  INTEGER,
        attempts      INTEGER NOT NULL DEFAULT 0,
        fail_reason   TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX idx_pending_directives_job ON pending_directives(job_id);
      CREATE INDEX idx_pending_directives_state ON pending_directives(state);
    `,
  },
  {
    // Explicit phase-completion handoffs (pr136-chief-handoff): the durable
    // intent an authorized bounded phase persists BEFORE admission/side
    // effects, its validated correlated completion, and the publication
    // record for the owed Gru decision. The debt itself lives in
    // job_obligations; the wake rides NotificationCenter's existing
    // action-required path. `pending_rebriefs.phase_id` binds a re-brief
    // marker pair to its phase row (host-owned identity, never the event
    // sequence). Identity = `phase-handoff:<job>:<source>:<generation>` —
    // generation is per-job monotonic; a replay of the same request returns
    // the same row, a genuinely new phase advances it. `intent_seq` is the
    // events watermark at acceptance: a completion at/before it can never
    // answer this phase (an older receipt cannot complete a newer phase).
    //
    // LANDING COLLISION (same convention as migration 10): id 12 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // another lane's migration lands first, integrate owner-merged main and
    // re-number ONLY this never-applied migration (never a hole).
    id: 12,
    name: 'phase-handoffs',
    sql: `
      CREATE TABLE phase_handoffs (
        phase_id        TEXT PRIMARY KEY,
        job_id          TEXT NOT NULL REFERENCES jobs(id),
        source          TEXT NOT NULL CHECK (source IN ('dispatch','silas-directive','silas-rebrief')),
        request_id      TEXT,
        generation      INTEGER NOT NULL,
        decision        TEXT NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('awaiting','completed','closed')),
        intent_seq      INTEGER NOT NULL,
        minion_id       TEXT,
        completion_seq  INTEGER,
        obligation_id   TEXT,
        notification_id TEXT,
        close_reason    TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );
      CREATE INDEX idx_phase_handoffs_job ON phase_handoffs(job_id);
      CREATE INDEX idx_phase_handoffs_state ON phase_handoffs(state);
      CREATE INDEX idx_phase_handoffs_request ON phase_handoffs(job_id, request_id);

      ALTER TABLE pending_rebriefs ADD COLUMN phase_id TEXT;
    `,
  },
  {
    // Bounded reconcile cursors (PR136 r4 repair, blocker 3): one tiny
    // durable round-robin pointer per reconcile scope. The phase-handoff
    // sweep reads only actionable rows and must still make fair progress
    // across bounded passes — without a persisted cursor a fresh pass
    // re-examines the same prefix and a later owed row never lands.
    // LANDING COLLISION (same convention as migrations 10/11): id 13 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 13,
    name: 'reconcile-cursors',
    sql: `
      CREATE TABLE reconcile_cursors (
        scope      TEXT PRIMARY KEY,
        cursor     INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // Canonical job amendments (owner ruling j-969): append-only versioned
    // acceptance amendments with explicit approval provenance, expected-
    // contract-hash concurrency and idempotency. The original job briefing is
    // never rewritten; later review rounds render the effective contract.
    // LANDING COLLISION (same convention as migrations 10-13): id 14 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 14,
    name: 'job-amendments',
    sql: `
      CREATE TABLE job_amendments (
        id                        TEXT PRIMARY KEY,
        job_id                    TEXT NOT NULL REFERENCES jobs(id),
        version                   INTEGER NOT NULL,
        body                      TEXT NOT NULL,
        body_sha256               TEXT NOT NULL,
        supersedes                TEXT NOT NULL,
        approval_by               TEXT NOT NULL,
        approval_reference        TEXT NOT NULL,
        previous_contract_sha256  TEXT NOT NULL,
        contract_sha256           TEXT NOT NULL,
        request_sha256            TEXT NOT NULL,
        idempotency_key           TEXT,
        created_at                TEXT NOT NULL,
        UNIQUE (job_id, version)
      );
      CREATE INDEX idx_job_amendments_job ON job_amendments(job_id);
      CREATE UNIQUE INDEX idx_job_amendments_idempotency
        ON job_amendments(job_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    `,
  },
  {
    // Sub-minions (issue #161): GC-owned child workers with tracked
    // parentage, idempotent admission and durable results.
    //
    // - `agents.parent_agent_id` is the durable parent link on the child's
    //   own agent row; `agents.parentage` is the honest category marker:
    //   'child' (has a parent), 'top-level' (explicitly parentless),
    //   NULL = legacy/unknown — never reparented from names or job patterns.
    // - `child_workers` is the admission record AND the lifetime creation
    //   counter: one row per LOGICAL child creation. The unique
    //   (parent_agent_id, idempotency_key) index makes a duplicate or
    //   lost-response retry replay the same row (payload-hash conflicts
    //   fail loud), and session resumes/replacement sessions never insert
    //   a second row. Counters are SQL aggregates over this table, so they
    //   survive restart by construction.
    // - `worktrees.kind` gains 'child' (a child lane's owner id is the
    //   child agent id). SQLite cannot alter a CHECK constraint, so the
    //   table is rebuilt in place; the runner's `foreignKeysOff` flag
    //   disables foreign keys around this migration's transaction and
    //   fails loud via `PRAGMA foreign_key_check` before COMMIT (see the
    //   Migration interface), so the rebuild can never commit a broken
    //   graph over worktree_processes' references.
    //
    // LANDING COLLISION (same convention as migrations 10-14): id 15 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    //
    // UPGRADE NOTE (review rounds 2-3): this id was edited while the
    // feature was still unmerged/unshipped. A ledger made by an
    // intermediate commit of this branch (old id-15 shape) is upgraded by
    // the additive migration 16, which backfills the child/agent binding
    // and guarantees the lookup index; the retired capability column is
    // retained here so fresh and upgraded schemas converge. No release
    // build carried either intermediate shape.
    id: 15,
    name: 'child-workers',
    // The worktrees table is rebuilt to widen its kind CHECK; the runner
    // disables foreign keys around this migration and verifies with
    // PRAGMA foreign_key_check before COMMIT (see Migration.foreignKeysOff).
    foreignKeysOff: true,
    sql: `
      CREATE TABLE worktrees_new (
        id         TEXT PRIMARY KEY,
        kind       TEXT NOT NULL CHECK (kind IN ('job','review','child')),
        repo_path  TEXT NOT NULL,
        repo_name  TEXT NOT NULL,
        path       TEXT NOT NULL UNIQUE,
        branch     TEXT,
        sha        TEXT NOT NULL,
        job_id     TEXT REFERENCES jobs(id),
        round_id   TEXT REFERENCES rounds(id),
        status     TEXT NOT NULL CHECK (status IN ('active','paused','swept')),
        note       TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        base_source TEXT CHECK (base_source IN ('origin','local-head-fallback'))
      );
      INSERT INTO worktrees_new
        (id, kind, repo_path, repo_name, path, branch, sha, job_id, round_id, status, note, created_at, updated_at, base_source)
        SELECT id, kind, repo_path, repo_name, path, branch, sha, job_id, round_id, status, note, created_at, updated_at, base_source
          FROM worktrees;
      DROP TABLE worktrees;
      ALTER TABLE worktrees_new RENAME TO worktrees;
      CREATE INDEX idx_worktrees_job ON worktrees(job_id);
      CREATE INDEX idx_worktrees_round ON worktrees(round_id);
      CREATE INDEX idx_worktrees_status ON worktrees(status);

      ALTER TABLE agents ADD COLUMN parent_agent_id TEXT REFERENCES agents(id);
      ALTER TABLE agents ADD COLUMN parentage TEXT CHECK (parentage IN ('top-level','child'));
      CREATE INDEX idx_agents_parent ON agents(parent_agent_id);
      -- RETIRED (issue #161 round 3): the parent capability is GC-mediated
      -- (in-process native tools), so no bearer column is used by the
      -- code. The column is retained in the schema so a ledger created by
      -- an earlier, unshipped commit of this branch CONVERGES with a fresh
      -- one (a later additive migration must never have to guess which
      -- shape it is upgrading).
      ALTER TABLE agents ADD COLUMN child_request_token_hash TEXT;

      CREATE TABLE child_workers (
        id              TEXT PRIMARY KEY,
        agent_id        TEXT REFERENCES agents(id),
        parent_agent_id TEXT NOT NULL REFERENCES agents(id),
        job_id          TEXT NOT NULL REFERENCES jobs(id),
        purpose         TEXT NOT NULL,
        authority       TEXT NOT NULL CHECK (authority IN ('read-only','writer')),
        task            TEXT NOT NULL,
        label           TEXT,
        idempotency_key TEXT NOT NULL,
        payload_hash    TEXT NOT NULL,
        state           TEXT NOT NULL CHECK (state IN ('queued','admitted','active','done','error','cancelled')),
        worktree_id     TEXT,
        branch          TEXT,
        session_file    TEXT,
        result_state    TEXT CHECK (result_state IN ('done','error','cancelled')),
        result_summary  TEXT,
        result_ref      TEXT,
        created_at      TEXT NOT NULL,
        admitted_at     TEXT,
        started_at      TEXT,
        finished_at     TEXT,
        updated_at      TEXT NOT NULL,
        UNIQUE (parent_agent_id, idempotency_key)
      );
      CREATE INDEX idx_child_workers_parent ON child_workers(parent_agent_id);
      CREATE INDEX idx_child_workers_job ON child_workers(job_id);
      CREATE INDEX idx_child_workers_state ON child_workers(state);
      CREATE INDEX idx_child_workers_agent ON child_workers(agent_id);
    `,
  },
  {
    // Issue #161 round-3 convergence: an intermediate, unshipped commit of
    // this branch created child_workers rows whose `agent_id` was bound
    // later at spawn (a runtime-minted id) or left NULL. The final model
    // makes `agent_id` equal the admission id from the start, so this
    // additive migration backfills the unbound rows and guarantees the
    // lookup index — a database made by EITHER pre-merge shape upgrades to
    // the same final schema. (Migration 15 keeps the retired capability
    // column for the same convergence reason; nothing reads it.)
    id: 16,
    name: 'child-workers-agent-binding',
    sql: `
      CREATE INDEX IF NOT EXISTS idx_child_workers_agent ON child_workers(agent_id);
      -- The intermediate shape left unspawned rows with NO agent row at
      -- all. Reconstruct the admission agent row BEFORE rebinding, or the
      -- foreign key on child_workers.agent_id would reject the update.
      INSERT INTO agents
        (id, role, label, job_id, round_id, state, last_activity, session_file, parent_agent_id, parentage, created_at, updated_at)
      SELECT cw.id, 'minion', cw.label, cw.job_id, NULL,
             CASE cw.state
               WHEN 'done' THEN 'idle'
               WHEN 'error' THEN 'error'
               WHEN 'cancelled' THEN 'disposed'
               ELSE 'spawning'
             END,
             NULL, cw.session_file, cw.parent_agent_id, 'child', cw.created_at, cw.updated_at
        FROM child_workers cw
       WHERE cw.agent_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = cw.id);
      UPDATE child_workers SET agent_id = id WHERE agent_id IS NULL;
    `,
  },
  {
    // Short heist names (owner-approved display, 2026-09-24): optional
    // authored job label. Renumbered 9 -> 10 -> 11 -> 17 across the main
    // integrations (worktree-base-source id 9; provider-recovery-waits
    // id 10; obligations/child-workers ids 11-16 on main); never applied
    // anywhere before this integration, so the renumber is safe and
    // history-free.
    id: 17,
    name: 'job-display-name',
    sql: 'ALTER TABLE jobs ADD COLUMN display_name TEXT;',
  },
  {
    // Durable approved pipeline queue (owner approvals j-239/j-1064):
    // complete approved executable briefings persist before any worker
    // exists, with a stable id, explicit priority, durable enqueue order,
    // prerequisite ids with explicit milestones, and exclusive scopes.
    // Only the authenticated enqueue boundary writes rows; the state
    // machine (waiting/ready/admitting/admitted/failed/cancelled) keeps
    // every claim atomic and crash-reconcilable. `enqueue_seq` is the
    // durable ordering key (UNIQUE); `request_id` is the idempotency
    // identity and `payload_hash` the changed-replay fence.
    // LANDING COLLISION (same convention as migrations 10–17): this
    // migration was born at branch-local id 14 on this unshipped lane;
    // owner-merged main landed job-amendments 14, child-workers 15,
    // child-workers-agent-binding 16 and job-display-name 17 (crew
    // labels) first, so the never-applied pipeline migration is
    // re-numbered to 18 (never a hole). No ledger outside this unshipped
    // branch ever applied it at an earlier id.
    id: 18,
    name: 'pipeline-entries',
    sql: `
      CREATE TABLE pipeline_entries (
        id               TEXT PRIMARY KEY,
        repo_path        TEXT NOT NULL,
        repo             TEXT NOT NULL,
        title            TEXT NOT NULL,
        briefing         TEXT NOT NULL,
        briefing_hash    TEXT NOT NULL,
        priority         INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 9),
        enqueue_seq      INTEGER NOT NULL UNIQUE,
        state            TEXT NOT NULL CHECK (state IN ('waiting','ready','admitting','admitted','failed','cancelled')),
        hold_reason      TEXT,
        prerequisites    TEXT NOT NULL DEFAULT '[]',
        exclusive_scopes TEXT NOT NULL DEFAULT '[]',
        request_id       TEXT NOT NULL UNIQUE,
        payload_hash     TEXT NOT NULL,
        job_id           TEXT,
        claim            TEXT,
        failure_reason   TEXT,
        failure_count    INTEGER NOT NULL DEFAULT 0,
        reconcile_note   TEXT,
        queued_at        TEXT NOT NULL,
        claimed_at       TEXT,
        admitted_at      TEXT,
        updated_at       TEXT NOT NULL
      );
      CREATE INDEX idx_pipeline_entries_state ON pipeline_entries(state);
      CREATE INDEX idx_pipeline_entries_seq ON pipeline_entries(enqueue_seq);
    `,
  },
  {
    // Deliverable kind (E19): implementation lanes owe a PR; review jobs
    // owe findings; artifact and investigation jobs owe a verified
    // handback. The Silas digest uses this so a delivered reviewer's
    // findings handback is never chased as a missing PR.
    id: 19,
    name: 'job-deliverable',
    sql: `ALTER TABLE jobs ADD COLUMN deliverable TEXT;`,
  },
  {
    // Decision memory (issue #218): typed holds and dispositions as state
    // the triggers can read, replacing prose-only memory ("resolved under
    // the existing hold"). Each row names its subject, the signal kinds it
    // covers, the basis fingerprint at decision time and the scheduled
    // re-look; `client_key` makes creates idempotent on retry and `by` is
    // a stored claim (issue #99), never identity proof. Rows are never
    // rewritten: clearing stamps cleared_* and the covering query stops
    // returning the row while history keeps it. Never query this table
    // directly from callers — go through LedgerApi's decision methods so
    // validation and event appends stay on one path.
    id: 20,
    name: 'decisions',
    sql: `
      CREATE TABLE decisions (
        id                TEXT PRIMARY KEY,
        subject           TEXT NOT NULL,   -- 'job:<id>' | 'pr:<repo>#<n>' | 'incident:<kind>:<key>'
        decision          TEXT NOT NULL CHECK (decision IN ('hold','dismissed','acted','superseded','covered')),
        covers            TEXT NOT NULL,   -- JSON array of signal kinds, e.g. ["pr-conflict","ci-failed"]
        basis_fingerprint TEXT,            -- head SHA / incident hash at decision time; NULL = any basis
        reason            TEXT NOT NULL,
        by                TEXT NOT NULL CHECK (by IN ('gru','silas','owner','code')),
        client_key        TEXT UNIQUE,     -- idempotency on retry
        created_at        TEXT NOT NULL,
        recheck_at        TEXT,            -- NULL = no scheduled re-look (still re-opens on basis change)
        cleared_at        TEXT,
        cleared_by        TEXT,
        cleared_reason    TEXT
      );
      CREATE INDEX idx_decisions_subject_active ON decisions(subject, cleared_at);
    `,
  },
  {
    // Report-job closure (issue #220): who commissioned a report-type job
    // (review / artifact / investigation) and what it reviewed. The PR URL
    // (`target_ref`) plus the exact reviewed head (`target_sha`) are the
    // facts the auto-supersede pass reads: a merged target or a head that
    // moved past the reviewed sha retires the owed commissioner decision.
    // NULL on legacy rows — the backfill CLI infers what the ledger can
    // prove and lists the rest for the owner; nothing here guesses.
    // LANDING COLLISION (same convention as migrations 10-20): id 21 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 21,
    name: 'job-report-closure',
    sql: `
      ALTER TABLE jobs ADD COLUMN commissioner TEXT;
      ALTER TABLE jobs ADD COLUMN target_ref TEXT;
      ALTER TABLE jobs ADD COLUMN target_sha TEXT;
      CREATE INDEX idx_jobs_status ON jobs(status);
      CREATE INDEX idx_jobs_pr_url ON jobs(pr_url);
    `,
  },
  {
    // Job family (megaminions): a job commissioned by another job's minion
    // — the build workflow's specialist reviewers — records the commissioning
    // job as its parent so the board nests it under that heist instead of
    // counting it as a peer. One level deep: a child never parents a child.
    // The backfill links only what the ledger proves exactly, and only
    // report-type children under PR-owing parents (so no row can become a
    // grandchild): (1) a commissioner that names a job in the same repo, and
    // (2) a target_ref equal to exactly ONE PR-owing job's pr_url in the
    // same repo. Ambiguous or unmatched rows stay top-level — nothing guessed.
    // LANDING COLLISION (same convention as migrations 10-21): id 22 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 22,
    name: 'job-parent',
    sql: `
      ALTER TABLE jobs ADD COLUMN parent_job_id TEXT REFERENCES jobs(id);
      CREATE INDEX idx_jobs_parent ON jobs(parent_job_id);
      UPDATE jobs SET parent_job_id = commissioner
       WHERE deliverable IN ('review', 'artifact', 'investigation')
         AND commissioner IS NOT NULL AND commissioner <> id
         AND EXISTS (
           SELECT 1 FROM jobs parent
            WHERE parent.id = jobs.commissioner AND parent.repo = jobs.repo
              AND (parent.deliverable IS NULL OR parent.deliverable = 'pr')
         );
      UPDATE jobs SET parent_job_id = (
           SELECT parent.id FROM jobs parent
            WHERE parent.pr_url = jobs.target_ref AND parent.repo = jobs.repo
              AND (parent.deliverable IS NULL OR parent.deliverable = 'pr')
         )
       WHERE parent_job_id IS NULL
         AND deliverable IN ('review', 'artifact', 'investigation')
         AND target_ref IS NOT NULL
         AND (
           SELECT COUNT(*) FROM jobs parent
            WHERE parent.pr_url = jobs.target_ref AND parent.repo = jobs.repo
              AND (parent.deliverable IS NULL OR parent.deliverable = 'pr')
         ) = 1;
    `,
  },
  {
    // Guarded interrupted-directive recovery (owner approval j-1348): the
    // terminal `retired` control closure keeps its audit facts and a
    // durable continuation hold on the request row. The hold is released
    // only by a fresh accepted directive/re-brief identity; NULL means
    // open. Additive and nullable: pre-existing rows keep exact meaning.
    // LANDING COLLISION (same convention as migrations 10-22): id 23 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 23,
    name: 'directive-retirement',
    sql: `
      ALTER TABLE pending_directives ADD COLUMN retired_at TEXT;
      ALTER TABLE pending_directives ADD COLUMN retired_by TEXT;
      ALTER TABLE pending_directives ADD COLUMN retire_reason TEXT;
      ALTER TABLE pending_directives ADD COLUMN retire_fingerprint TEXT;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_state TEXT;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_head TEXT;
      ALTER TABLE pending_directives ADD COLUMN hold_released_by TEXT;
      ALTER TABLE pending_directives ADD COLUMN hold_released_at TEXT;
      CREATE INDEX idx_pending_directives_hold ON pending_directives(job_id, state, hold_released_by);
    `,
  },
  {
    // Supersede-and-resume (owner rules 2026-10-08): every new amendment
    // declares whether it requires implementation (`material`) or not
    // (`administrative`); pre-existing rows stay NULL = unclassified and
    // never gate review. A directive request records the required work
    // revision it was composed with, so its delivery carries that revision
    // as the service-bound acknowledgement. Additive and nullable.
    // LANDING COLLISION (same convention as migrations 10-23): renumber
    // ONLY this never-applied migration if main lands id 24 first.
    id: 24,
    name: 'work-revision',
    sql: `
      ALTER TABLE job_amendments ADD COLUMN effect TEXT CHECK (effect IS NULL OR effect IN ('material','administrative'));
      ALTER TABLE pending_directives ADD COLUMN work_revision INTEGER;
    `,
  },
  {
    id: 25,
    name: 'gru-mailbox',
    sql: `
      CREATE TABLE gru_mailbox (
        id TEXT PRIMARY KEY,
        item TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    id: 26,
    name: 'intake-review-acceptance',
    sql: `
      CREATE TABLE intake_reviews (
        token TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        intake_id TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reviewed','rejected','approved')),
        record TEXT NOT NULL
      );
      CREATE UNIQUE INDEX intake_one_approval ON intake_reviews(repo_path, intake_id, revision_id) WHERE status = 'approved';
      CREATE TABLE intake_review_heads (
        repo_path TEXT NOT NULL,
        intake_id TEXT NOT NULL,
        token TEXT NOT NULL REFERENCES intake_reviews(token),
        PRIMARY KEY(repo_path, intake_id)
      );
    `,
  },
  {
    id: 27,
    name: 'intake-recovery-query-indexes',
    sql: `
      CREATE INDEX idx_intake_reviews_scope ON intake_reviews(repo_path, intake_id, revision_id);
      CREATE INDEX idx_pipeline_enqueued_entry ON events(json_extract(payload, '$.entry_id'))
        WHERE kind = 'pipeline.enqueued' AND json_valid(payload);
    `,
  },
  {
    // Approved GH-286 integration-only ordinal change: unshipped candidate
    // 26 becomes 28; landed main 25–27 and original native SQL stay intact.
    id: 28,
    name: 'directive-native-progress',
    sql: `
      ALTER TABLE pending_directives ADD COLUMN request_kind TEXT CHECK (request_kind IS NULL OR request_kind IN ('directive','rebrief'));
      ALTER TABLE pending_directives ADD COLUMN source_context TEXT;
      ALTER TABLE pending_directives ADD COLUMN authority_epoch INTEGER;
      ALTER TABLE pending_directives ADD COLUMN contract_snapshot TEXT;
      ALTER TABLE pending_directives ADD COLUMN contract_sha256 TEXT;
      ALTER TABLE pending_directives ADD COLUMN dispatch_started_at TEXT;
      ALTER TABLE pending_directives ADD COLUMN native_target TEXT;
      ALTER TABLE pending_directives ADD COLUMN native_binding TEXT;
      ALTER TABLE pending_directives ADD COLUMN recovery_checkpoint TEXT;
      ALTER TABLE pending_directives ADD COLUMN recovery_decision TEXT;
      CREATE TABLE rebrief_recovery_decisions (
        marker_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
        fingerprint TEXT NOT NULL, successor_id TEXT, event_seq INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX directive_recovery_generation ON events(
        json_extract(payload, '$.request_id'), json_extract(payload, '$.generation'))
        WHERE kind = 'silas.directive-recovery-decided';
      CREATE UNIQUE INDEX rebrief_recovery_generation ON events(
        json_extract(payload, '$.marker_id'), json_extract(payload, '$.generation'))
        WHERE kind = 'silas.rebrief-recovery-decided';
      CREATE UNIQUE INDEX recovery_owner_resolution_identity ON events(
        json_extract(payload, '$.subject_kind'), json_extract(payload, '$.subject_id'), json_extract(payload, '$.resolution_id'))
        WHERE kind = 'ruling.recorded' AND json_extract(payload, '$.permission') = 'fresh-current-approved-recovery-successor';
      CREATE UNIQUE INDEX recovery_owner_confirmation_identity ON events(
        json_extract(payload, '$.subject_kind'), json_extract(payload, '$.subject_id'), json_extract(payload, '$.resolution_id'))
        WHERE kind = 'silas.recovery-owner-stop-confirmed';
    `,
  },
  {
    // Owner decisions (owner release 2026-10-11): a needs-owner
    // notification may carry typed decision metadata (question, context,
    // recommendation, reserved class, options) supplied at the write
    // boundary, and a recorded owner decision on that row. Additive and
    // nullable: pre-existing rows keep exact meaning (no decision, no
    // recorded choice). Decided state is deliberately distinct from ack
    // and resolution — recording a decision never proves its follow-on
    // operation succeeded.
    // LANDING COLLISION: main landed migrations 26-28, so this never-applied
    // migration takes id 29; the schema remains contiguous and forward-only.
    id: 29,
    name: 'notification-owner-decisions',
    sql: `
      ALTER TABLE notifications ADD COLUMN decision_json TEXT;
      ALTER TABLE notifications ADD COLUMN decided_at TEXT;
      ALTER TABLE notifications ADD COLUMN decided_by TEXT;
      ALTER TABLE notifications ADD COLUMN decided_option TEXT;
    `,
  },
  {
    // #464: a recorded lane process that left its tree (no longer
    // enumerated there and dead, or its tree swept) moves to `exited`. SQLite
    // cannot widen a CHECK in place, so the table is rebuilt; nothing
    // references it. Rows already stranded under swept trees move now.
    id: 30,
    name: 'worktree-processes-exited',
    sql: `
      CREATE TABLE worktree_processes_new (
        worktree_id TEXT NOT NULL REFERENCES worktrees(id),
        pid         INTEGER NOT NULL,
        command     TEXT NOT NULL,
        evidence    TEXT NOT NULL CHECK (evidence IN ('argv','cwd','registry')),
        state       TEXT NOT NULL CHECK (state IN ('live','killed','exited')),
        first_seen  TEXT NOT NULL,
        last_seen   TEXT NOT NULL,
        PRIMARY KEY (worktree_id, pid)
      );
      INSERT INTO worktree_processes_new (worktree_id, pid, command, evidence, state, first_seen, last_seen)
        SELECT worktree_id, pid, command, evidence, state, first_seen, last_seen FROM worktree_processes;
      DROP TABLE worktree_processes;
      ALTER TABLE worktree_processes_new RENAME TO worktree_processes;
      CREATE INDEX idx_worktree_processes_wt ON worktree_processes(worktree_id);
      -- Rows a sweep already left live under a swept tree exited with it,
      -- each tree's move audited like a live sweep's (registry rows stay
      -- with their own reconcile).
      INSERT INTO events (ts, kind, agent_id, job_id, round_id, lens, payload)
        SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'worktree.processes-exited', NULL, w.job_id, w.round_id, NULL,
               json_object('id', w.id, 'pids', json_group_array(p.pid), 'reason', 'worktree-swept')
          FROM worktrees w
          JOIN (SELECT worktree_id, pid FROM worktree_processes WHERE state = 'live' AND evidence <> 'registry' ORDER BY pid) p
            ON p.worktree_id = w.id
         WHERE w.status = 'swept'
         GROUP BY w.id
         ORDER BY w.id;
      UPDATE worktree_processes SET state = 'exited'
       WHERE state = 'live' AND evidence <> 'registry'
         AND worktree_id IN (SELECT id FROM worktrees WHERE status = 'swept');
    `,
  },
  {
    // #486: lane provenance. Each lane incarnation gets a random token that
    // every session spawned in it carries (GRU_LANE_TOKEN), so a process
    // that detached from the session is still known as the lane's. Lanes
    // not yet swept get theirs now, so sessions spawned after the upgrade
    // carry it. A process reaped by its token is recorded with evidence
    // `lane-token`; SQLite cannot widen a CHECK in place, so the process
    // table is rebuilt as in migration 30.
    id: 31,
    name: 'worktree-lane-token',
    sql: `
      ALTER TABLE worktrees ADD COLUMN lane_token TEXT;
      UPDATE worktrees SET lane_token = lower(hex(randomblob(16))) WHERE status <> 'swept';
      CREATE UNIQUE INDEX idx_worktrees_lane_token ON worktrees(lane_token) WHERE lane_token IS NOT NULL;
      CREATE TABLE worktree_processes_new (
        worktree_id TEXT NOT NULL REFERENCES worktrees(id),
        pid         INTEGER NOT NULL,
        command     TEXT NOT NULL,
        evidence    TEXT NOT NULL CHECK (evidence IN ('argv','cwd','registry','lane-token')),
        state       TEXT NOT NULL CHECK (state IN ('live','killed','exited')),
        first_seen  TEXT NOT NULL,
        last_seen   TEXT NOT NULL,
        PRIMARY KEY (worktree_id, pid)
      );
      INSERT INTO worktree_processes_new (worktree_id, pid, command, evidence, state, first_seen, last_seen)
        SELECT worktree_id, pid, command, evidence, state, first_seen, last_seen FROM worktree_processes;
      DROP TABLE worktree_processes;
      ALTER TABLE worktree_processes_new RENAME TO worktree_processes;
      CREATE INDEX idx_worktree_processes_wt ON worktree_processes(worktree_id);
    `,
  },
  {
    // A live retirement's write-boundary context (recovery obligation
    // generation/plan revision/state, control epoch, approved work revision
    // and contract) lives on the row beside `retire_expected_state`/`_head`,
    // so reading a retired row never scans events. Rows retired earlier keep
    // NULL: their context was never recorded. An owner abandonment of a live
    // request (state `failed`, outcome and producer custody unknown) records
    // who and why, and its open continuation hold rides the existing
    // `hold_released_*` columns. An abandoned re-brief marker generation is
    // deleted like a retired one; its audit identity and hold live in
    // `rebrief_abandonments`. Additive. LANDING COLLISION (same convention
    // as migrations 10-31): renumber ONLY this never-applied migration if
    // main lands id 32 first.
    id: 32,
    name: 'directive-retirement-context',
    sql: `
      ALTER TABLE pending_directives ADD COLUMN retire_expected_generation INTEGER;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_plan_revision INTEGER;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_obligation_state TEXT;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_authority_epoch INTEGER;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_work_revision INTEGER;
      ALTER TABLE pending_directives ADD COLUMN retire_expected_contract_sha256 TEXT;
      ALTER TABLE pending_directives ADD COLUMN abandoned_at TEXT;
      ALTER TABLE pending_directives ADD COLUMN abandoned_by TEXT;
      ALTER TABLE pending_directives ADD COLUMN abandon_reason TEXT;
      CREATE TABLE rebrief_abandonments (
        marker_id        TEXT PRIMARY KEY,
        job_id           TEXT NOT NULL REFERENCES jobs(id),
        payload_hash     TEXT NOT NULL,
        baseline_seq     INTEGER NOT NULL,
        abandoned_at     TEXT NOT NULL,
        abandoned_by     TEXT NOT NULL,
        abandon_reason   TEXT NOT NULL,
        event_seq        INTEGER NOT NULL,
        hold_released_by TEXT,
        hold_released_at TEXT
      );
      CREATE INDEX idx_rebrief_abandonments_hold ON rebrief_abandonments(job_id, hold_released_by);
    `,
  },
  {
    // #523: the durable intent of a canceled-request closeout — binning a job
    // whose only live request was deferred before reaching its worker. One
    // row per (request, generation); `open` means the service owes the
    // remaining steps (a crash resumes it), `stopped` a guard that refused
    // after preflight, `complete` and `superseded` are terminal. At most one
    // `open`/`stopped` intent per request. Additive: no existing table
    // changes. LANDING COLLISION (same convention as migrations 10-32):
    // renumber ONLY this never-applied migration if main lands id 33 first.
    id: 33,
    name: 'request-closeouts',
    sql: `
      CREATE TABLE request_closeouts (
        closeout_id         TEXT PRIMARY KEY,
        job_id              TEXT NOT NULL REFERENCES jobs(id),
        request_id          TEXT NOT NULL REFERENCES pending_directives(request_id),
        generation          INTEGER NOT NULL CHECK (generation >= 1),
        payload_hash        TEXT NOT NULL,
        job_status          TEXT NOT NULL,
        intent_seq          INTEGER NOT NULL,
        state               TEXT NOT NULL CHECK (state IN ('open','stopped','complete','superseded')),
        superseded_reason   TEXT CHECK (superseded_reason IS NULL OR superseded_reason IN ('job-status','request-state','later-work','control-event')),
        requested_by        TEXT NOT NULL CHECK (requested_by IN ('gru','unattributed')),
        reason              TEXT,
        blockers            TEXT NOT NULL DEFAULT '[]',
        blocker_fingerprint TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        UNIQUE (request_id, generation)
      );
      CREATE UNIQUE INDEX idx_request_closeouts_active ON request_closeouts(request_id) WHERE state IN ('open','stopped');
      CREATE INDEX idx_request_closeouts_job ON request_closeouts(job_id);
    `,
  },
  {
    // #534: a process row's `command` is recorded with its credentials masked,
    // so two commands that differ only in a credential read the same. The row
    // also carries the SHA-256 hex of the RAW command line, which is what a
    // decision that a live process is the recorded one compares. A row written
    // before this column keeps NULL: its identity is unknown, so it never
    // authorises a kill or a registry match by its masked text. Additive.
    // LANDING COLLISION (same convention as migrations 10-33): renumber ONLY
    // this never-applied migration if main lands id 34 first.
    id: 34,
    name: 'worktree-process-command-digest',
    sql: `
      ALTER TABLE worktree_processes ADD COLUMN command_sha256 TEXT;
    `,
  },
  {
    // #523: owner approvals. Gru proposes one owner-reserved action on a FOR
    // YOU card and the owner's Approve makes the server carry it out; this is
    // the durable record of each proposal and where it stands (`proposed`,
    // `approved`, `executing`, then `succeeded`, `denied`, `refused` or
    // `withdrawn`). At most one non-terminal record per request, so a crash
    // resumes the one operation and never starts a second. Additive: no
    // existing table changes. LANDING COLLISION (same convention as
    // migrations 10-33): renumber ONLY this never-applied migration if main
    // lands id 34 first.
    id: 35,
    name: 'owner-approvals',
    sql: `
      CREATE TABLE owner_approvals (
        id                    TEXT PRIMARY KEY,
        kind                  TEXT NOT NULL CHECK (kind IN ('directive-abandon')),
        request_id            TEXT NOT NULL REFERENCES pending_directives(request_id),
        job_id                TEXT NOT NULL REFERENCES jobs(id),
        fence_state           TEXT NOT NULL CHECK (fence_state IN ('dispatching','admitted')),
        fence_payload_hash    TEXT NOT NULL,
        fence_debt_generation INTEGER,
        reason                TEXT NOT NULL,
        idempotency_key       TEXT NOT NULL UNIQUE,
        body_fingerprint      TEXT NOT NULL,
        notification_id       TEXT NOT NULL UNIQUE,
        state                 TEXT NOT NULL CHECK (state IN ('proposed','approved','executing','succeeded','denied','refused','withdrawn')),
        attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        executing_seq         INTEGER,
        abandonment_event_seq INTEGER,
        refusal_code          TEXT,
        refusal_blockers      TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_owner_approvals_active ON owner_approvals(request_id) WHERE state IN ('proposed','approved','executing');
      CREATE INDEX idx_owner_approvals_job ON owner_approvals(job_id);
    `,
  },
  {
    // #523: the result a producer closes an owner card with. The follow-through
    // that carried out (or refused) the owner's choice, and the withdrawal of a
    // proposal that went stale, each give a detail; until now it lived only in
    // the `notification.resolved` event, so the card the owner looks at showed
    // its original text and a "resolved" chip. Kept on the row, the board can
    // render it on the card itself. Additive and nullable: a row resolved
    // before this migration (or by a path that gives no detail) keeps null.
    // LANDING COLLISION: renumber ONLY this never-applied migration if main
    // lands id 35 first.
    //
    // The board keeps an owner card in its snapshot for a while after it
    // resolves (so its result can be read however many notifications arrived
    // since it was posted); the partial index makes that range read cheap.
    id: 36,
    name: 'notification-resolution-detail',
    sql: `
      ALTER TABLE notifications ADD COLUMN resolution_detail TEXT;
      CREATE INDEX idx_notifications_resolved_at ON notifications(resolved_at) WHERE resolved_at IS NOT NULL;
    `,
  },
  {
    // #564 (#503 P7): a closeout that leaves the job parked. The intent row
    // now records which S3 it owes — `bin` (the #523 closeout: bin the job,
    // close obligations `job-terminal`/`binned`) or `keep-parked` (settle only
    // this request's recovery obligation, resolve its card, leave the hold in
    // place). The row's `job_status` cannot stand in: a bin intent started on
    // a parked job stores the same `parked`. Additive and defaulted, so every
    // intent written before this migration reads as `bin`.
    // LANDING COLLISION (same convention as migrations 10-36): renumber ONLY
    // this never-applied migration if main lands id 37 first.
    id: 37,
    name: 'request-closeout-mode',
    sql: `
      ALTER TABLE request_closeouts ADD COLUMN mode TEXT NOT NULL DEFAULT 'bin' CHECK (mode IN ('bin','keep-parked'));
    `,
  },
  {
    // #551: the briefing-review gate now runs on pipeline admission. A refused
    // readiness check is a WAIT, not a failed attempt, so the entry keeps its
    // accepted brief and records the exact gate refusal here
    // (`<code>: <detail>`) instead of spending a bounded admission failure.
    // The column is nullable: every row written before this migration (and
    // every entry the gate admits) has no deferral.
    // LANDING COLLISION (same convention as migrations 10-37): renumber ONLY
    // this never-applied migration if main lands id 38 first.
    id: 38,
    name: 'pipeline-defer-reason',
    sql: 'ALTER TABLE pipeline_entries ADD COLUMN defer_reason TEXT;',
  },
  {
    // #565: owner approvals of every owner-reserved action, not only the
    // directive abandonment. The row becomes subject-generic: `subject_kind`
    // (`directive`, `rebrief-marker` or `recovery`) plus `subject_id` name
    // what the Approve is bound to, `request_id` is the directive subject's
    // id only (a re-brief marker and a recovery subject are not directive
    // requests), the recovery kinds keep their ten-fence contract in
    // `fence_contract_json` with `resolution_id` and — for a stop — the
    // ruling's own `expected_resolution_fingerprint`, and `fence_state`
    // applies only to a live directive. SQLite cannot widen a CHECK in place,
    // so the table is rebuilt as in migration 30; every row written before
    // this migration is a directive abandonment, and the mapping keeps it
    // one. The one-active-record index is re-keyed from `request_id` to
    // `(subject_kind, subject_id)` so a re-brief marker and a recovery
    // subject fence exactly as a directive request does. LANDING COLLISION
    // (same convention as migrations 10-38): renumber ONLY this never-applied
    // migration if main lands id 39 first.
    id: 39,
    name: 'owner-approvals-subject-kind',
    sql: `
      CREATE TABLE owner_approvals_new (
        id                            TEXT PRIMARY KEY,
        kind                          TEXT NOT NULL CHECK (kind IN ('directive-abandon','rebrief-abandon','recovery-owner-resolution','recovery-owner-stop')),
        subject_kind                  TEXT NOT NULL CHECK (subject_kind IN ('directive','rebrief-marker','recovery')),
        subject_id                    TEXT NOT NULL,
        request_id                    TEXT REFERENCES pending_directives(request_id),
        job_id                        TEXT NOT NULL REFERENCES jobs(id),
        fence_state                   TEXT CHECK (fence_state IS NULL OR fence_state IN ('dispatching','admitted')),
        fence_payload_hash            TEXT,
        fence_debt_generation         INTEGER,
        fence_contract_json           TEXT,
        resolution_id                 TEXT,
        expected_resolution_fingerprint TEXT,
        reason                        TEXT NOT NULL,
        idempotency_key               TEXT NOT NULL UNIQUE,
        body_fingerprint              TEXT NOT NULL,
        notification_id               TEXT NOT NULL UNIQUE,
        state                         TEXT NOT NULL CHECK (state IN ('proposed','approved','executing','succeeded','denied','refused','withdrawn')),
        attempts                      INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        executing_seq                 INTEGER,
        abandonment_event_seq         INTEGER,
        refusal_code                  TEXT,
        refusal_blockers              TEXT,
        created_at                    TEXT NOT NULL,
        updated_at                    TEXT NOT NULL,
        CHECK (
          (kind = 'directive-abandon' AND subject_kind = 'directive' AND request_id = subject_id
             AND fence_state IS NOT NULL AND fence_payload_hash IS NOT NULL AND fence_contract_json IS NULL
             AND resolution_id IS NULL AND expected_resolution_fingerprint IS NULL)
          OR (kind = 'rebrief-abandon' AND subject_kind = 'rebrief-marker' AND request_id IS NULL
             AND fence_state IS NULL AND fence_payload_hash IS NOT NULL AND fence_contract_json IS NULL
             AND resolution_id IS NULL AND expected_resolution_fingerprint IS NULL)
          OR (kind = 'recovery-owner-resolution' AND subject_kind = 'recovery' AND request_id IS NULL
             AND fence_state IS NULL AND fence_payload_hash IS NULL AND fence_contract_json IS NOT NULL
             AND resolution_id IS NOT NULL AND expected_resolution_fingerprint IS NULL)
          OR (kind = 'recovery-owner-stop' AND subject_kind = 'recovery' AND request_id IS NULL
             AND fence_state IS NULL AND fence_payload_hash IS NULL AND fence_contract_json IS NOT NULL
             AND resolution_id IS NOT NULL AND expected_resolution_fingerprint IS NOT NULL)
        )
      );
      INSERT INTO owner_approvals_new (id, kind, subject_kind, subject_id, request_id, job_id, fence_state,
          fence_payload_hash, fence_debt_generation, fence_contract_json, resolution_id, expected_resolution_fingerprint,
          reason, idempotency_key, body_fingerprint, notification_id, state, attempts, executing_seq,
          abandonment_event_seq, refusal_code, refusal_blockers, created_at, updated_at)
        SELECT id, kind, 'directive', request_id, request_id, job_id, fence_state, fence_payload_hash,
          fence_debt_generation, NULL, NULL, NULL, reason, idempotency_key, body_fingerprint, notification_id,
          state, attempts, executing_seq, abandonment_event_seq, refusal_code, refusal_blockers, created_at, updated_at
        FROM owner_approvals;
      DROP TABLE owner_approvals;
      ALTER TABLE owner_approvals_new RENAME TO owner_approvals;
      CREATE UNIQUE INDEX idx_owner_approvals_active ON owner_approvals(subject_kind, subject_id) WHERE state IN ('proposed','approved','executing');
      CREATE INDEX idx_owner_approvals_job ON owner_approvals(job_id);
    `,
  },
  {
    // Evidence amendments (#633): an approved correction of the record only
    // (PR body, docs, diagnosis, cited names) raises no work revision. The
    // effect CHECK cannot be altered in place, so the table is rebuilt with
    // every row and index unchanged; no other table references it. LANDING
    // COLLISION (same convention as migrations 10-39): renumber ONLY this
    // never-applied migration if main lands id 40 first.
    id: 40,
    name: 'amendment-evidence-effect',
    sql: `
      CREATE TABLE job_amendments_new (
        id                        TEXT PRIMARY KEY,
        job_id                    TEXT NOT NULL REFERENCES jobs(id),
        version                   INTEGER NOT NULL,
        body                      TEXT NOT NULL,
        body_sha256               TEXT NOT NULL,
        supersedes                TEXT NOT NULL,
        approval_by               TEXT NOT NULL,
        approval_reference        TEXT NOT NULL,
        previous_contract_sha256  TEXT NOT NULL,
        contract_sha256           TEXT NOT NULL,
        request_sha256            TEXT NOT NULL,
        idempotency_key           TEXT,
        created_at                TEXT NOT NULL,
        effect                    TEXT CHECK (effect IS NULL OR effect IN ('material','evidence','administrative')),
        UNIQUE (job_id, version)
      );
      INSERT INTO job_amendments_new (id, job_id, version, body, body_sha256, supersedes, approval_by,
          approval_reference, previous_contract_sha256, contract_sha256, request_sha256, idempotency_key, created_at, effect)
        SELECT id, job_id, version, body, body_sha256, supersedes, approval_by, approval_reference,
          previous_contract_sha256, contract_sha256, request_sha256, idempotency_key, created_at, effect
        FROM job_amendments;
      DROP TABLE job_amendments;
      ALTER TABLE job_amendments_new RENAME TO job_amendments;
      CREATE INDEX idx_job_amendments_job ON job_amendments(job_id);
      CREATE UNIQUE INDEX idx_job_amendments_idempotency
        ON job_amendments(job_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    `,
  },
  {
    // #640: a pipeline entry may carry one dispatch correction, attached
    // while it waits and handed to the dispatch that admits it. The column
    // holds JSON `{ body, supersedes, approval: { by, reference },
    // attached_at }`; the accepted briefing is never edited. Nullable: every
    // row written before this migration carries none.
    // LANDING COLLISION (same convention as migrations 10-40): renumbered
    // from 40 after main landed `amendment-evidence-effect` there; renumber
    // ONLY this never-applied migration if main lands id 41 first.
    id: 41,
    name: 'pipeline-correction',
    sql: 'ALTER TABLE pipeline_entries ADD COLUMN correction TEXT;',
  },
  {
    // The briefing leaves the `jobs` row (docs/EVENT-LOOP-STALLS.md). SQLite
    // keeps a row's values in column order and six columns were added after
    // `briefing`, so reading any of them walked the briefing's overflow pages,
    // on the event loop. The text moves to its own table in this one
    // transaction. `jobs.briefing` STAYS, always NULL: dropping it would
    // rewrite every row again for nothing once it is empty, and a ledger on an
    // older migration prefix still keeps the text there. The two triggers hold
    // "always NULL": a write of text into the retired column (an older process
    // still running against this ledger, or new code by mistake) fails loudly
    // instead of storing text that nothing reads. No VACUUM: it rewrites the
    // whole file under an exclusive lock at boot. The freed pages are reused.
    // A build without this migration refuses the migrated ledger at boot (the
    // unknown-version guard in `migrate`).
    // LANDING COLLISION (same convention as migrations 10-41): id 42 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 42,
    name: 'job-briefing-table',
    sql: `
      CREATE TABLE job_briefings (
        job_id   TEXT PRIMARY KEY REFERENCES jobs(id),
        briefing TEXT NOT NULL
      );
      INSERT INTO job_briefings (job_id, briefing)
        SELECT id, briefing FROM jobs WHERE briefing IS NOT NULL;
      UPDATE jobs SET briefing = NULL WHERE briefing IS NOT NULL;
      CREATE TRIGGER jobs_briefing_retired_insert BEFORE INSERT ON jobs
        WHEN NEW.briefing IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'jobs.briefing is retired: the briefing lives in job_briefings'); END;
      CREATE TRIGGER jobs_briefing_retired_update BEFORE UPDATE OF briefing ON jobs
        WHEN NEW.briefing IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'jobs.briefing is retired: the briefing lives in job_briefings'); END;
    `,
  },
  {
    // #665: a job's own verify scopes live with the job, not in the shared
    // `.gru-command/worktree.toml`. One row per (job, scope, revision): the
    // highest revision of a name is its current declaration, and the earlier
    // ones stay for the job's reviewers. Each declaration is also a
    // `verification.scope-declared` event carrying the command's SHA-256 and
    // length, never its text. The verify path reads the current row of one
    // name through the primary-key index, or the names alone, which that
    // index covers. `command` is the last column: a long one spills to
    // overflow pages that only a read of it walks
    // (docs/EVENT-LOOP-STALLS.md). A build without this migration refuses
    // the migrated ledger at boot (the unknown-version guard in `migrate`).
    // LANDING COLLISION (same convention as migrations 10-42): id 43 is a
    // branch-local next-contiguous number for an UNSHIPPED feature; if
    // owner-merged main lands first, re-number ONLY this never-applied
    // migration (never a hole).
    id: 43,
    name: 'job-verify-scopes',
    sql: `
      CREATE TABLE job_verify_scopes (
        job_id         TEXT NOT NULL REFERENCES jobs(id),
        scope          TEXT NOT NULL,
        revision       INTEGER NOT NULL CHECK (revision >= 1),
        declared_at    TEXT NOT NULL,
        command_sha256 TEXT NOT NULL,
        command_bytes  INTEGER NOT NULL,
        lint           TEXT NOT NULL,
        command        TEXT NOT NULL,
        PRIMARY KEY (job_id, scope, revision)
      );
    `,
  },
  {
    // Guarded, one-time replacement of a held pipeline correction. The hold
    // witness is an incarnation, not a timestamp or a reason: even a hold
    // released and re-established in the same millisecond is different.
    // Existing held rows (including enqueue-held rows) receive one at upgrade.
    // The private transition preserves both complete canonical versions; the
    // admission proof is written with the same-id job and its first amendment.
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 44 first.
    id: 44,
    name: 'pipeline-held-correction-supersession',
    sql: `
      ALTER TABLE pipeline_entries ADD COLUMN hold_witness TEXT;
      ALTER TABLE pipeline_entries ADD COLUMN protected_claim_token TEXT;
      UPDATE pipeline_entries SET hold_witness = lower(hex(randomblob(16))) WHERE hold_reason IS NOT NULL;
      CREATE TABLE pipeline_correction_supersessions (
        entry_id TEXT PRIMARY KEY REFERENCES pipeline_entries(id),
        predecessor_version TEXT NOT NULL,
        predecessor_correction TEXT NOT NULL,
        predecessor_actor TEXT,
        correction_version TEXT NOT NULL,
        correction TEXT NOT NULL,
        hold_witness TEXT NOT NULL,
        actor TEXT NOT NULL,
        superseded_at TEXT NOT NULL
      );
      CREATE TABLE pipeline_protected_admissions (
        entry_id TEXT PRIMARY KEY REFERENCES pipeline_entries(id),
        job_id TEXT NOT NULL REFERENCES jobs(id),
        claim_token TEXT NOT NULL,
        correction_version TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        briefing_hash TEXT NOT NULL,
        amendment_id TEXT NOT NULL REFERENCES job_amendments(id)
      );
    `,
  },
  {
    // Plan room (#693, docs/PLAN-ROOM.md): a plan, its Blueprint as numbered
    // revisions, and the deck of questions the planner asks the owner. A
    // question's identity is (plan, key): the planner's own key is what
    // refuses asking an answered question twice, and card_revision counts
    // its wordings so an answer names the one the owner saw. Status columns
    // carry no CHECK, so a later state needs no table rebuild; the row
    // mappers in src/ledger/plans.ts refuse a status they do not know, so a
    // new state still ships with its own migration (an older build must
    // refuse the ledger, not misread it). The large TEXT columns (body,
    // card) are last (docs/EVENT-LOOP-STALLS.md).
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 45 first.
    id: 45,
    name: 'plans',
    sql: `
      CREATE TABLE plans (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        repo               TEXT,
        status             TEXT NOT NULL,
        blueprint_revision INTEGER NOT NULL CHECK (blueprint_revision >= 0),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE TABLE plan_blueprints (
        plan_id    TEXT NOT NULL REFERENCES plans(id),
        revision   INTEGER NOT NULL CHECK (revision >= 1),
        created_at TEXT NOT NULL,
        body       TEXT NOT NULL,
        PRIMARY KEY (plan_id, revision)
      );
      CREATE TABLE plan_questions (
        plan_id       TEXT NOT NULL REFERENCES plans(id),
        key           TEXT NOT NULL,
        seq           INTEGER NOT NULL CHECK (seq >= 1),
        status        TEXT NOT NULL,
        card_revision INTEGER NOT NULL CHECK (card_revision >= 1),
        asked_at      TEXT NOT NULL,
        answered_at   TEXT,
        parked_at     TEXT,
        note          TEXT,
        answer        TEXT,
        card          TEXT NOT NULL,
        PRIMARY KEY (plan_id, key),
        UNIQUE (plan_id, seq)
      );
    `,
  },
  {
    // The planner's conversation (#693, docs/PLAN-ROOM.md): one row per
    // message of a plan, in order. An owner message carries delivered_at
    // once a planner turn that read it has replied; until then it is still
    // owed to her, across a restart too. plan_questions.answered_by says who
    // recorded an answer: the owner on the card, or the planner from what
    // the owner said in conversation (null on a row answered before this
    // migration, which only the owner could have answered).
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 46 first.
    id: 46,
    name: 'plan-messages',
    sql: `
      CREATE TABLE plan_messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id      TEXT NOT NULL REFERENCES plans(id),
        author       TEXT NOT NULL,
        question_key TEXT,
        created_at   TEXT NOT NULL,
        delivered_at TEXT,
        body         TEXT NOT NULL
      );
      CREATE INDEX plan_messages_by_plan ON plan_messages (plan_id, id);
      ALTER TABLE plan_questions ADD COLUMN answered_by TEXT;
    `,
  },
  {
    // The Blueprint as a document (#693 phase 2, docs/PLAN-ROOM.md). A
    // revision says its format: 1 is phase 1's Markdown, which every row
    // written before this migration is and which stays readable; 2 is the
    // JSON document (src/plans/blueprint-doc.ts) in the same body column.
    // The row mapper refuses a format it does not know, so a later format
    // ships with its own migration. plan_marks holds what the owner marked
    // (an assumption kept, an idea starred) outside the revisions, so the
    // planner's next revision cannot erase it; one row per (plan, kind,
    // key), and a keep lapses (its row goes) when the assumption's words
    // change. plan_messages.about is the step or assumption an owner
    // message was sent from, as JSON. plans.planner_read is what the plan's
    // newest planner turn read of it (answers and marks, at the turn's start
    // and at each of her own reads, plus the answers she recorded after it,
    // and whether the turn still runs) and plans.planner_dealt the same for the
    // newest turn that ended well; plan_blueprints.knew is what a revision's
    // writer knew of the answers, so the view can say which answers changed
    // since the revision was drawn. All three are JSON; the Markdown rows of
    // phase 1 have no knew.
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 47 first.
    id: 47,
    name: 'plan-blueprint-documents',
    sql: `
      ALTER TABLE plan_blueprints ADD COLUMN format INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE plan_marks (
        plan_id   TEXT NOT NULL REFERENCES plans(id),
        kind      TEXT NOT NULL,
        key       TEXT NOT NULL,
        marked_at TEXT NOT NULL,
        text      TEXT NOT NULL,
        PRIMARY KEY (plan_id, kind, key)
      );
      ALTER TABLE plan_messages ADD COLUMN about TEXT;
      ALTER TABLE plan_blueprints ADD COLUMN knew TEXT;
      ALTER TABLE plans ADD COLUMN planner_read TEXT;
      ALTER TABLE plans ADD COLUMN planner_dealt TEXT;
    `,
  },
  {
    // The owner's "This is a game" switch on a plan that has no repository
    // yet (#744, owner ruling 2026-12-19): 1 = a game plan from the start.
    id: 48,
    name: 'plan-game-flag',
    sql: `
      ALTER TABLE plans ADD COLUMN game INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // The owner's note with a recorded decision (FOR YOU "Add context or
    // ask", 2026-12-20): what the owner wrote in the card's box when they
    // pressed an option. Nullable: every earlier decision carries none.
    id: 49,
    name: 'notification-decided-note',
    sql: `
      ALTER TABLE notifications ADD COLUMN decided_note TEXT;
    `,
  },
  {
    // Gru's "How it works" drawings (2026-12-20, src/explainers/explainer-doc.ts):
    // one row per drawing, never edited (a correction is a new row). sources
    // and flow are JSON, parsed again on every read; asked is the owner's
    // question, or NULL.
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 50 first.
    id: 50,
    name: 'explainers',
    sql: `
      CREATE TABLE explainers (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL,
        asked      TEXT,
        sources    TEXT NOT NULL,
        flow       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    // The task profile a pipeline entry's job runs on (#799): named on
    // `POST /api/pipeline/enqueue` and passed to dispatch at admission.
    // Nullable: an entry that names none (every software entry, every entry
    // accepted before this) has NULL.
    // LANDING COLLISION: renumber only this unshipped migration if main takes
    // id 51 first.
    id: 51,
    name: 'pipeline-entry-profile',
    sql: `
      ALTER TABLE pipeline_entries ADD COLUMN profile TEXT;
    `,
  },
];
