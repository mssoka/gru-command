import { DatabaseSync } from 'node:sqlite';

/** One statement the ledger's connection ran, in the order it ran. */
export interface SpiedStatement {
  /** `prepare` = a statement the caller then steps; `exec` = raw SQL. */
  readonly kind: 'prepare' | 'exec';
  readonly sql: string;
}

export interface SqlSpy {
  /** Everything recorded so far (a live view; no copy per call). */
  readonly statements: readonly SpiedStatement[];
  /** Drop what was recorded — a phase boundary, not a new spy. */
  clear(): void;
  /** Put `DatabaseSync` back exactly as it was found. */
  restore(): void;
}

/**
 * Record the SQL that actually runs on `node:sqlite` connections.
 *
 * `LedgerApi` takes the raw `DatabaseSync` handle, so the one seam every
 * statement passes through is the class's own `prepare`/`exec` — patched here
 * for the life of the spy and restored afterwards. A test therefore asserts
 * the SHAPE of the reads a path issues (which columns, which statements, how
 * many), which is what makes the shared-read narrowing and the board's
 * statement bound checkable without a timing bound: materialising 13 MB of
 * briefing text on a 1 157-job ledger is a property of the SQL, not of the
 * host's speed.
 *
 * The spy is process-wide while it is active (the same convention the ledger's
 * own tests use for a real handle); keep one spy per test and restore it in a
 * `finally`.
 */
export function spyOnSql(): SqlSpy {
  const statements: SpiedStatement[] = [];
  const proto = DatabaseSync.prototype as unknown as {
    prepare: (this: DatabaseSync, sql: string, ...rest: unknown[]) => unknown;
    exec: (this: DatabaseSync, sql: string, ...rest: unknown[]) => unknown;
  };
  const originalPrepare = proto.prepare;
  const originalExec = proto.exec;
  proto.prepare = function patchedPrepare(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    statements.push({ kind: 'prepare', sql });
    return originalPrepare.call(this, sql, ...rest);
  };
  proto.exec = function patchedExec(this: DatabaseSync, sql: string, ...rest: unknown[]) {
    statements.push({ kind: 'exec', sql });
    return originalExec.call(this, sql, ...rest);
  };
  return {
    statements,
    clear: () => {
      statements.length = 0;
    },
    restore: () => {
      proto.prepare = originalPrepare;
      proto.exec = originalExec;
    },
  };
}

/** SQL text of every recorded statement. */
export function sqlText(statements: readonly SpiedStatement[]): readonly string[] {
  return statements.map((statement) => statement.sql);
}

/** The statements that READ the jobs table (a jobs row projection), whatever
 * the alias or the filters. */
export function jobReads(statements: readonly SpiedStatement[]): readonly string[] {
  return sqlText(statements).filter((sql) => /\bFROM\s+jobs\b/iu.test(sql));
}

/** The reads that carry a job's briefing — the ones no per-pass path may
 * issue: a statement that reads or joins `job_briefings`, where the text lives,
 * or a `jobs` read that selects the old column or `*`. */
export function briefingReads(statements: readonly SpiedStatement[]): readonly string[] {
  const jobRows = new Set(jobReads(statements).filter((sql) => /\bbriefing\b/iu.test(sql) || /\bSELECT\s+(\*|(?:[a-z_]+\.)?\*)/iu.test(sql)));
  return sqlText(statements).filter((sql) => jobRows.has(sql) || /\b(?:FROM|JOIN)\s+job_briefings\b/iu.test(sql));
}
