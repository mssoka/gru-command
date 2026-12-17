import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import type { GruCommandConfig } from '../config.js';
import type { LogLevel } from '../logger.js';
import { LaneSubmoduleWorkError, type WorktreeManager } from './manager.js';
import { LaneResidueError } from './handoff.js';
import { DurableSweepAckHoldError, durableSweepAckHold, durableSweepAckHoldWhileTreeStands } from './release-protection.js';
import type { LedgerApi } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import { parseSilasActionRuleId } from '../dispatch/silas-rules.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Worktree lane HTTP surface (Perkins r4 split): the release/answer
 * endpoints live WITH the manager — the pause-and-ask join and its
 * answer path are one subsystem. Claims only /api/dispatch/release;
 * every other dispatch path belongs to the core's server.
 *
 * The ask/answer contract: a paused response carries the FULL process
 * list (pid, command, how it was tied to the tree) and the ask note —
 * a human acknowledges against that payload. confirm_kill answers the
 * RECORDED ask (see the manager); it is accepted for job, round, or
 * raw worktree ids, so every pause is answerable by construction.
 */

export interface WorktreeServerOptions {
  readonly config: GruCommandConfig;
  readonly manager: WorktreeManager;
  /** Issue #161: child-worker records (the job release refuses while a
   * non-terminal child still owns a lane). */
  readonly ledger?: LedgerApi;
  readonly log?: Log;
}

export interface WorktreeServer {
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** The messages along an error's cause chain, outermost first (bounded): the
 * outer message of a custody refusal is generic, and the check that fired is in
 * its causes. */
function reasonsOf(error: unknown): readonly string[] {
  const reasons: string[] = [];
  for (let current: unknown = error; current instanceof Error && reasons.length < 6; current = current.cause) reasons.push(current.message);
  return reasons.length > 0 ? reasons : [String(error)];
}

function strField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optStrField(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function createWorktreeServer(options: WorktreeServerOptions): WorktreeServer {
  const log = options.log ?? (() => {});
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const manager = options.manager;

  function authed(req: IncomingMessage, res: ServerResponse): boolean {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return false;
    }
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (.+)$/.exec(header.trim()) : null;
    const token = match === null ? null : match[1] ?? null;
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        seen += chunk.length;
        if (seen > 512 * 1024) {
          rejectBody(new Error('request body exceeds 512 KiB'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            rejectBody(new Error('request body must be a JSON object'));
            return;
          }
          resolveBody(parsed as Record<string, unknown>);
        } catch (error) {
          rejectBody(new Error(`request body is not valid JSON: ${String(error)}`));
        }
      });
      req.on('error', (error) => rejectBody(error));
    });
  }

  async function handleRelease(req: IncomingMessage, res: ServerResponse, releasing: { worktreeId: string | null }): Promise<void> {
    if (!authed(req, res)) return;
    const body = await readBody(req);
    const confirmKill = body['confirm_kill'] === true;
    // #427: an operator may discard submodule work the removal destroys
    // (every other release refuses it by name), naming the digest of the
    // refusal it answers: the discard covers only the work that refusal
    // showed, and the manager refuses again when it changed. It audits it.
    const discardField = body['discard_submodule_work'];
    if (discardField !== undefined && discardField !== false && (typeof discardField !== 'string' || !/^[0-9a-f]{16}$/u.test(discardField))) {
      json(res, 400, {
        error: 'bad_request',
        detail: 'discard_submodule_work carries the digest a submodule refusal named (16 hex characters): it discards only the work that refusal showed',
      });
      return;
    }
    const discardSubmoduleWork = typeof discardField === 'string' ? discardField : undefined;
    const baseBranch = optStrField(body, 'base_branch');
    // Sweep-ack provenance (issue #117, g21): a silas release must name the
    // rule that fired it (sweep-ack — the releaseEligible digest row), so
    // the silas.lane-released receipt is attributable end-to-end. Any other
    // caller releases without silas provenance, exactly as before.
    const by = optStrField(body, 'by');
    const silasRelease = by === 'silas';
    let silasRule: string | null = null;
    if (silasRelease) {
      silasRule = parseSilasActionRuleId(optStrField(body, 'rule_id'));
      if (silasRule !== 'sweep-ack') {
        json(res, 400, {
          error: 'bad_request',
          detail: 'a silas release carries rule_id "sweep-ack" — no other rule releases a lane',
        });
        return;
      }
      if (options.ledger === undefined) {
        json(res, 503, { error: 'not_configured', detail: 'no ledger wired — a silas release cannot be receipted' });
        return;
      }
    }
    const rawId = optStrField(body, 'worktree_id') ?? optStrField(body, 'round_id');
    // Resolve the lane: an explicit worktree/round id, or the job's lane.
    let worktreeId: string;
    if (rawId !== undefined) {
      worktreeId = rawId;
      if (manager.getWorktree(worktreeId) === null) {
        json(res, 404, { error: 'not_found', detail: `no worktree "${worktreeId}" in the registry` });
        return;
      }
    } else {
      const jobId = strField(body, 'job_id');
      // The JOB's own lane — never a linked review or child lane that
      // happens to share the job id (issue #161: child lanes are registered
      // under the same job scope).
      const lanes = manager.listWorktrees({ jobId });
      const active = lanes.find((lane) => lane.kind === 'job' && lane.status !== 'swept');
      if (active === undefined) {
        json(res, 404, { error: 'not_found', detail: 'no active worktree for this job' });
        return;
      }
      worktreeId = active.id;
    }
    // Issue #161: a release never abandons a live child worker — whatever
    // selector the caller used (job_id, an explicit job lane, or an
    // explicit child lane). The manager's OS-process enumeration cannot
    // prove an in-process child ceased, so the durable record decides.
    // From here a failure's log line names the lane.
    releasing.worktreeId = worktreeId;
    const lane = manager.getWorktree(worktreeId);
    if (lane !== null && options.ledger !== undefined) {
      const outstanding = options.ledger.unfinishedChildWorkersOf(lane);
      if (outstanding.length > 0) {
        json(res, 409, {
          error: 'active_child_workers',
          detail:
            (lane.kind === 'child'
              ? `child worker "${lane.id}" is still non-terminal — cancel it (POST /api/dispatch/children/${lane.id}/cancel) first`
              : `job "${lane.jobId ?? ''}" has ${outstanding.length} non-terminal child worker(s) — cancel them first (POST /api/dispatch/children/:id/cancel)`),
          child_ids: outstanding.map((child) => child.id),
        });
        return;
      }
    }
    // A silas release enforces the sweep-ack rule's OWN firing condition —
    // a terminal job still holding its own lane — instead of trusting the
    // caller's digest read (issue #117 review): a live job is never swept
    // mechanically, an already-swept lane cannot mint a duplicate receipt,
    // and confirm_kill stays a human-only acknowledgment (pause-and-ask).
    // Fail loud BEFORE acting — never release a lane whose rule-hit cannot
    // be recorded or whose precondition failed.
    if (silasRelease) {
      if (confirmKill) {
        json(res, 400, {
          error: 'bad_request',
          detail: 'a silas release cannot carry confirm_kill — acknowledging a paused sweep is a human decision',
        });
        return;
      }
      if (discardSubmoduleWork !== undefined) {
        json(res, 400, {
          error: 'bad_request',
          detail: 'a silas release cannot carry discard_submodule_work — destroying submodule work is an operator decision',
        });
        return;
      }
      if (lane?.status === 'swept') {
        json(res, 409, {
          error: 'already_swept',
          detail: `lane "${worktreeId}" is already swept — a re-release mints no second sweep-ack receipt`,
        });
        return;
      }
      const releasedJobId = lane?.kind === 'job' ? lane.jobId : null;
      if (releasedJobId === null) {
        json(res, 400, {
          error: 'bad_request',
          detail: 'a silas release must resolve to a job lane — raw or round lanes carry no job receipt',
        });
        return;
      }
      const ledger = options.ledger;
      if (ledger === undefined) throw new Error('no ledger wired for a silas release');
      const releaseJob = ledger.getJob(releasedJobId);
      if (releaseJob === null || !isJobTerminal(releaseJob.status)) {
        json(res, 409, {
          error: 'job_not_terminal',
          detail: `job "${releasedJobId}" is ${releaseJob?.status ?? 'unknown'} — sweep-ack releases only terminal lanes`,
        });
        return;
      }
      // Direct Silas attribution does not add generic temporary coverage:
      // only an uncleared, indefinite hold independently preserves a tree
      // that still stands; a missing tree is reconciled without removal.
      const durable = lane === null
        ? durableSweepAckHold(ledger, releasedJobId)
        : durableSweepAckHoldWhileTreeStands(ledger, releasedJobId, lane.path);
      if (durable !== null) {
        json(res, 409, {
          error: 'decision_hold',
          detail: `an active decision (${durable.id}) indefinitely holds the job's lane release`,
        });
        return;
      }
    }
    const result = await manager.release({
      worktreeId,
      ...(confirmKill ? { confirmKill: true } : {}),
      ...(discardSubmoduleWork !== undefined ? { discardSubmoduleWork } : {}),
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      ...(silasRelease ? { respectDurableSweepAckHold: true } : {}),
    });
    if (silasRelease && options.ledger !== undefined) {
      // The sweep-ack receipt lands on the JOB only after the release
      // actually succeeded — a refused release (a live child worker, a
      // paused tree) records nothing, so no false rule-hit is counted.
      // A paused result is a refusal: the pause-and-ask rule stays
      // absolute, and the next sweep re-derives the row.
      const releasedJobId = lane?.kind === 'job' ? lane.jobId : null;
      if (releasedJobId !== null && result.status === 'swept') {
        options.ledger.appendCustomEvent({
          kind: 'silas.lane-released',
          jobId: releasedJobId,
          payload: {
            worktree_id: worktreeId,
            rule_id: 'sweep-ack',
            by: 'silas',
            branch_disposition: result.branch,
          },
        });
      }
    }
    // The answer payload: status, the FULL process list when paused (the
    // human acknowledges against it), the ask note, the preserve record.
    json(res, 200, result);
  }

  return {
    requestHook(req, res, path): boolean {
      if (!(req.method === 'POST' && path === '/api/dispatch/release')) return false;
      const startedAt = Date.now();
      // The lane being released, once it is resolved: a failure's log line names
      // it, and the check that fired (the outer message of a custody refusal is
      // generic; the check is in its causes).
      const releasing: { worktreeId: string | null } = { worktreeId: null };
      handleRelease(req, res, releasing)
        .catch((error: unknown) => {
          const message = String(error instanceof Error ? error.message : error);
          log('error', 'worktree release handler failed', {
            path,
            error: message,
            worktree_id: releasing.worktreeId,
            check: error instanceof Error ? error.name : 'unknown',
            reasons: reasonsOf(error),
            ...(error instanceof LaneResidueError ? { residue: error.residue } : {}),
          });
          if (!res.headersSent && error instanceof DurableSweepAckHoldError) {
            json(res, 409, { error: 'decision_hold', detail: message });
            return;
          }
          // A submodule refusal carries the digest a discard must name (#427).
          const submodules = error instanceof LaneSubmoduleWorkError ? { digest: error.digest, submodules: error.submodules } : {};
          // The removal ran and a resource of the lane's own still stands: not a
          // bad request. Its row stays active, and a later release finishes it.
          if (!res.headersSent && error instanceof LaneResidueError) {
            json(res, 409, { error: 'lane_residue', detail: message, residue: error.residue });
            return;
          }
          if (!res.headersSent) json(res, 400, { error: 'bad_request', detail: message, ...submodules });
        })
        .finally(() => {
          log('info', 'worktree release request', {
            path,
            status: res.statusCode,
            duration_ms: Date.now() - startedAt,
          });
        });
      return true;
    },
  };
}
