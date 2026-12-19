import { capturePortLaneHandoff } from '../worktrees/handoff.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { LogLevel } from '../logger.js';
import {
  ChildWorkerConflictError,
  RecordNotFound,
  type ChildWorkerAuthority,
  type ChildWorkerRecord,
  type LedgerApi,
} from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import { isAdmittedBlind } from './blind-review.js';
import type { AgentHandle, NativeAgentTool, SpawnOptions } from '../runtime/types.js';
import { CHILD_WORKER_TOOLS, adapterCessationEvidence } from '../runtime/types.js';
import { promptWithTerminalVerdict } from '../runtime/prompt-verdict.js';
import {
  settleRetries,
  RetrySettlementUnavailableError,
  type PacingGate,
  type RetrySettlement,
} from '../runtime/pacing.js';
import { parseTranscriptContent } from '../transcripts/service.js';
import type { Role } from '../config.js';
import type { WorktreeLane, WorktreePort } from './worktree-port.js';
import type { DiskFloorGate, FloorAdmission } from '../maintenance/disk.js';
import type { ResolvedTaskProfile } from '../game-dev.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Tracked child workers ("sub-minions", issue #161): GC-owned nested
 * workers with durable parentage, idempotent admission through the
 * authenticated dispatch surface, their own lane/session/lifecycle, and a
 * durable result the parent can discover. GC — not a provider-native
 * delegation extension — owns admission, identity, cancellation and the
 * result record.
 *
 * Decisions settled here (issue #161 "decisions to settle at planning"):
 * - Naming/category: children are a RELATIONSHIP over minion-role
 *   sessions (no sixth role): the child's agent row carries
 *   `parentage = 'child'` + `parent_agent_id`, and the board renders
 *   top-level vs child from that honest marker (legacy rows stay
 *   unknown).
 * - Physical topology: unchanged — a child is an independent GC-managed
 *   session, not a mandated separate OS process.
 * - Fanout bound: children never spawn children, and one parent admits
 *   at most MAX_CHILDREN_PER_PARENT logical children. Admission also
 *   refuses `budget` when the shared resident pool has no free permit and
 *   no reclaimable idle minion, so a parent waiting on its child can never
 *   deadlock the pool (the issue's named budget/capacity precondition)
 *   while genuinely runnable children still queue FIFO in the registry.
 * - Parent capability: a top-level minion receives a scoped, parent-bound
 *   capability token (only its hash is stored) that authorizes child
 *   requests/reads/cancels for THAT parent; the operator pairing token
 *   remains a superset authority. The token is written to a private
 *   credential file (0600) named in the minion's briefing — never the
 *   operator token.
 * - Result storage: the ledger `child_workers` row carries the terminal
 *   outcome plus the child's own final report text (anchored to the
 *   turn's transcript suffix), with the session file as the reference.
 */

/** One parent admits at most this many logical children (bounded fanout;
 * a named, documented cap — not an arbitrary tool-call/duration bound). */
export const MAX_CHILDREN_PER_PARENT = 4;
/** Bounded task authority: the task text a child may be commissioned with. */
export const CHILD_TASK_MAX_CHARS = 8_000;
export const CHILD_PURPOSE_MAX_CHARS = 500;
export const CHILD_IDEMPOTENCY_KEY_MAX_CHARS = 200;
/** Stored result summaries are bounded (the full report stays readable in
 * the session transcript). */
export const CHILD_RESULT_SUMMARY_MAX_CHARS = 8_000;

/** Tool sets per bounded authority: a read-only child physically cannot
 * write (the runtime is given the narrowed set); a writer child gets the
 * minion role's full set. */
export const READ_ONLY_CHILD_TOOLS: readonly string[] = ['read', 'grep', 'find', 'ls'];

/** Rejection codes name the failed precondition (issue #161 acceptance 1).
 * `budget` is the shared resident-capacity precondition: refusal (not an
 * unsatisfiable queue) when no permit is free and none can be reclaimed. */
export type ChildWorkerRefusalCode =
  | 'invalid_request'
  | 'unknown_parent'
  | 'parent_not_permitted'
  | 'nested_delegation'
  | 'parent_expired'
  | 'job_held'
  | 'job_mismatch'
  | 'parent_lane_unavailable'
  | 'task_names_parent_lane'
  | 'fanout_cap'
  | 'budget'
  | 'idempotency_conflict';

/** Whether `text` names the directory `path` itself or something inside
 * it: the match must end the path (a following `/`, or a character that
 * cannot continue a file name), so `/lanes/job-1` does not match
 * `/lanes/job-12` or `/lanes/job-1-notes`. */
function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const next = text.slice(at + path.length, at + path.length + 2);
    if (next === '' || !/^(?:[\w-]|\.[\w])/u.test(next)) return true;
  }
  return false;
}

/** A named, user-actionable admission refusal. The HTTP surface maps the
 * code + status directly; internal callers get the same truth. */
export class ChildWorkerRefusal extends Error {
  constructor(
    readonly code: ChildWorkerRefusalCode,
    readonly status: number,
    detail: string,
  ) {
    super(detail);
    this.name = 'ChildWorkerRefusal';
  }
}

export interface ChildWorkerRequestInput {
  readonly parentAgentId: string;
  readonly jobId: string;
  readonly purpose: string;
  readonly authority: string;
  readonly task: string;
  readonly idempotencyKey: string;
  readonly label?: string;
}

export interface ChildWorkerAdmission {
  readonly record: ChildWorkerRecord;
  /** True when this call replayed an already-admitted logical child. */
  readonly idempotent: boolean;
}

/** A child-worker spawn may carry a pre-reserved resident permit. */
export type ChildWorkerSpawner = (
  role: Role,
  options: SpawnOptions,
  residentRelease?: () => void,
) => Promise<AgentHandle>;

/** The supervisor's per-agent restart policy (late-bound). */
export type ChildRestartPolicy =
  | { readonly options: SpawnOptions }
  | { readonly refuse: string };

export interface ChildWorkerServiceOptions {
  readonly ledger: LedgerApi;
  readonly worktrees: WorktreePort;
  readonly spawner: ChildWorkerSpawner;
  /** Provider pacing: a child turn consumes the same worker pool as any
   * other minion turn (FIFO; never preempted). Absent = off. */
  readonly workerGate?: PacingGate;
  /** Provider pacing: the bounded settlement of an automatic rate-limit
   * retry covering the just-delivered child turn (supervisor-backed in
   * production). A child result is recorded only after any pending retry
   * has settled — a `done`/`error` never races a recovery still in flight
   * (#160 delivery truth). Absent = no interlock. */
  readonly retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  /** Service-stopping signal: aborts queued admission, disposes live child
   * handles and marks non-terminal children cancelled with the stop named. */
  readonly stopSignal?: AbortSignal;
  /** The disk floor (#427 PR 3): awaited before a writer child's lane is
   * created. Absent = no floor. */
  readonly diskFloor?: Pick<DiskFloorGate, 'admitLane'>;
  /** Resident-budget probe for the admission deadlock fence. `available`
   * is free capacity; `reclaimable` is the budget's OWN eligible-idle
   * count (never a bare health-state guess). Absent = no probe. */
  readonly residentProbe?: () => {
    readonly available: number;
    readonly reclaimable: number;
  };
  /** Atomic resident reservation (the same FIFO pool spawn charges): a
   * child reserves its permit at run start, so a free-seat probe race can
   * never admit an unsatisfiable queue. Absent = the spawner charges. */
  readonly reserveResident?: (signal?: AbortSignal) => Promise<() => void>;
  /** The task profile the parent's job was assigned (null: none). A child
   * runs on it — runtime, model and thinking — as its parent does; a job
   * without one leaves the child on the minion role's config. A malformed
   * record throws, and the child ends with that named error. */
  readonly taskProfileFor?: (jobId: string) => ResolvedTaskProfile | null;
  readonly log?: Log;
}

/** Render the briefing a child worker receives. The child is a bounded
 * worker with ONE task; the report requirement is explicit so the durable
 * result carries the child's own words, never a fabricated delivery. */
export function renderChildBriefing(input: {
  childId: string;
  parentAgentId: string;
  jobId: string;
  purpose: string;
  authority: ChildWorkerAuthority;
  task: string;
  worktreePath: string;
  branch: string | null;
  baseSha: string | null;
}): string {
  const authorityLine =
    input.authority === 'read-only'
      ? [
          'Authority: read-only. Your tools cannot write. Do not attempt to',
          'modify, create, or delete files; report findings, evidence, and',
          'uncertainty instead.',
        ]
      : [
          'Authority: writer. Commit your work to your own branch; never merge,',
          'never push, and never touch another lane\'s working tree.',
        ];
  return [
    `Child worker briefing — ${input.childId}`,
    `Parent: ${input.parentAgentId} (job ${input.jobId})`,
    `Purpose: ${input.purpose}`,
    `Lane: ${input.worktreePath}${input.branch === null ? ' (detached read-only checkout)' : ` (branch ${input.branch})`}`,
    ...(input.baseSha === null ? [] : [`Base head: ${input.baseSha}`]),
    '',
    ...authorityLine,
    '',
    'TASK:',
    input.task,
    '',
    'You are an independent GC-managed child worker: work only inside this',
    'lane. You cannot commission further workers. End your turn with a',
    'completion report: what you did, the evidence, and any blockers or',
    'uncertainty.',
  ].join('\n');
}

/** Count assistant entries in a session transcript (the anchor for
 * "this turn's report"). NULL = unreadable/absent: a failed baseline is
 * never treated as an empty session (a later readable transcript could
 * otherwise donate a prior turn's report). */
export function countAssistantEntries(sessionFile: string | null): number | null {
  if (sessionFile === null) return null;
  try {
    const { entries, tornLines } = parseTranscriptContent(readFileSync(sessionFile, 'utf-8'));
    // A torn/corrupt transcript must not anchor at zero: the parser's
    // tolerance would otherwise hide a partial prior turn.
    if (tornLines > 0) return null;
    return entries.filter((entry) => entry.kind === 'assistant').length;
  } catch {
    return null;
  }
}

/** A trailing transcript entry that is not part of the report: a raw
 * stream frame, or a claude-code turn's successful result frame. */
function isInertTrailer(entry: { readonly kind: string; readonly text: string; readonly isError: boolean }): boolean {
  return entry.kind === 'other' || (entry.kind === 'system' && !entry.isError && entry.text === 'turn result: success');
}

/**
 * Extract the child's own FINAL report from the transcript suffix after
 * `fromAssistantIndex` — the entries THIS child turn produced. The report
 * must be the turn's LAST transcript entry (a trailing assistant message):
 * an interim progress message followed by more work (or by no closing
 * message) is NOT a completion report and returns null, so the result
 * records a named collection failure instead of publishing commentary as
 * a durable result. `fromAssistantIndex` null = an unreadable baseline,
 * which also refuses (the anchor cannot be proven).
 */
export function extractFinalReport(
  sessionFile: string | null,
  fromAssistantIndex: number | null,
): string | null {
  if (sessionFile === null || fromAssistantIndex === null) return null;
  try {
    const { entries, tornLines } = parseTranscriptContent(readFileSync(sessionFile, 'utf-8'));
    if (tornLines > 0) return null;
    const last = entries.at(-1);
    // Trailing non-message frames (claude raw stream frames) are inert, and
    // so is a claude-code turn's own SUCCESS result frame, which follows its
    // last assistant message; a failed turn's result is not, so it refuses.
    // The final message itself must still be the assistant report.
    let candidateIndex = entries.length - 1;
    while (candidateIndex >= 0 && isInertTrailer(entries[candidateIndex]!)) candidateIndex -= 1;
    const candidate = entries[candidateIndex];
    if (last === undefined || candidate === undefined || candidate.kind !== 'assistant') return null;
    // Count assistant entries up to and including the candidate — it must
    // sit at or after this turn's anchor.
    const assistantUpTo = entries
      .slice(0, candidateIndex + 1)
      .filter((entry) => entry.kind === 'assistant').length;
    if (assistantUpTo <= fromAssistantIndex) return null;
    const text = candidate.text.trim();
    if (text === '') return null;
    return text.length > CHILD_RESULT_SUMMARY_MAX_CHARS
      ? `${text.slice(0, CHILD_RESULT_SUMMARY_MAX_CHARS)}…`
      : text;
  } catch {
    return null;
  }
}

interface ChildRun {
  readonly controller: AbortController;
  handle: AgentHandle | null;
  /** Set by an explicit cancel/shutdown; the terminal writer records it. */
  cancelReason: string | null;
  /** The run's own promise (cancel awaits it for the proof-aware result). */
  task: Promise<void> | null;
}

export class ChildWorkerService {
  private readonly opts: ChildWorkerServiceOptions;
  private readonly log: Log;
  private readonly controller = new AbortController();
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Live runs by child id (queued/running) — cancellation handles. */
  private readonly live = new Map<string, ChildRun>();

  constructor(opts: ChildWorkerServiceOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    if (opts.stopSignal !== undefined) {
      if (opts.stopSignal.aborted) this.controller.abort();
      else opts.stopSignal.addEventListener('abort', () => this.controller.abort(), { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  // ------------------------------------------------------------------
  // GC-mediated parent tools (the minion-facing request surface)
  // ------------------------------------------------------------------

  /**
   * The product-native tools OFFERED to a parent session (issue #161):
   * request/list/cancel bound to one agent id by CLOSURE. No bearer secret
   * reaches the session or its filesystem — the runtime executes these in
   * the service process, so a sibling worker cannot impersonate the
   * parent the way a readable credential file would allow. Whether a
   * session gets them is decided by the registry on the runtime the spawn
   * resolved to (`decideSessionTools`), never here.
   */
  parentTools(agentId: string): readonly NativeAgentTool[] {
    const stringField = (input: Record<string, unknown>, field: string): string => {
      const value = input[field];
      if (typeof value !== 'string' || value.trim() === '') {
        throw new ChildWorkerRefusal('invalid_request', 400, `${field} must be a non-empty string`);
      }
      return value;
    };
    const toolInput = (input: unknown): Record<string, unknown> =>
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const authorityManifest = (capability: string): string => JSON.stringify({ version: 1, capability, parentAgentId: agentId,
      maxChildrenPerParent: MAX_CHILDREN_PER_PARENT, maxPurposeChars: CHILD_PURPOSE_MAX_CHARS,
      maxTaskChars: CHILD_TASK_MAX_CHARS, maxIdempotencyKeyChars: CHILD_IDEMPOTENCY_KEY_MAX_CHARS });
    const failureText = (error: unknown): string => {
      const refusal = childRefusalStatus(error);
      return JSON.stringify({
        error: refusal?.code ?? 'failed',
        detail: refusal?.detail ?? String(error instanceof Error ? error.message : error),
      });
    };
    return [
      {
        name: CHILD_WORKER_TOOLS.request,
        boundAgentId: agentId,
        description:
          'Commission ONE independent GC-tracked child worker (a bounded minion) for this session\'s job. ' +
          'The child gets its own session, durable result and its own lane, a checkout of your last commit: ' +
          'it sees committed work only, never your uncommitted changes. Commit what the child must see first. ' +
          'Give the task in words and repository-relative paths, never your own lane path (a task that names it ' +
          'is refused). Read-only authority cannot write; writer authority gets its own branch. Children cannot ' +
          'spawn children. Use the returned child_id with list_child_workers to discover the result. ' +
          'If the turn that got your briefing ends before the child does, and you have not opened your pull request, ' +
          'GC wakes you with the child\'s result, so there is no need to wait for it. Any later turn that ends counts as ' +
          'your delivery: GC does not wake you after it, and list_child_workers still shows the result.',
        authorityManifest: authorityManifest('request-child-worker'),
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['purpose', 'authority', 'task', 'idempotency_key'],
          properties: {
            purpose: { type: 'string', description: 'Why this child is needed (bounded, <=500 chars).' },
            authority: { type: 'string', enum: ['read-only', 'writer'], description: 'Bounded task authority.' },
            task: { type: 'string', description: 'The task the child executes (bounded, <=8000 chars).' },
            idempotency_key: { type: 'string', description: 'Caller-supplied key; a retry with the same key returns the same child.' },
            label: { type: 'string', description: 'Optional short label.' },
          },
        },
        execute: async (input) => {
          try {
            const fields = toolInput(input);
            const parent = this.opts.ledger.getAgent(agentId);
            if (parent === null || parent.jobId === null) {
              throw new ChildWorkerRefusal('unknown_parent', 404, `parent agent "${agentId}" is not a bound minion session`);
            }
            const admission = this.request({
              parentAgentId: agentId,
              jobId: parent.jobId,
              purpose: stringField(fields, 'purpose'),
              authority: stringField(fields, 'authority'),
              task: stringField(fields, 'task'),
              idempotencyKey: stringField(fields, 'idempotency_key'),
              ...(typeof fields['label'] === 'string' && fields['label'].trim() !== '' ? { label: fields['label'] } : {}),
            });
            return {
              text: JSON.stringify({
                child_id: admission.record.id,
                state: admission.record.state,
                authority: admission.record.authority,
                idempotent: admission.idempotent,
              }),
              details: { childId: admission.record.id, state: admission.record.state },
            };
          } catch (error) {
            return { text: failureText(error) };
          }
        },
      },
      {
        name: CHILD_WORKER_TOOLS.list,
        boundAgentId: agentId,
        description:
          'List this session\'s GC-tracked child workers with their lifecycle state and durable result ' +
          '(result_state, result_summary, result_ref). This is how a parent discovers completion or failure.',
        authorityManifest: authorityManifest('list-child-workers'),
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: async () => {
          const records = this.opts.ledger.listChildWorkers({ parentAgentId: agentId });
          // #161 (6): the parent has now read every ended child's result
          // itself, so no wake carries them.
          this.opts.ledger.recordChildResultsSeen(agentId, records.filter((child) => child.resultState !== null).map((child) => child.id), 'list');
          const children = records.map((child) => ({
            child_id: child.id,
            purpose: child.purpose,
            authority: child.authority,
            state: child.state,
            result_state: child.resultState,
            result_summary: child.resultSummary,
            result_ref: child.resultRef,
          }));
          return { text: JSON.stringify({ children }), details: { count: children.length } };
        },
      },
      {
        name: CHILD_WORKER_TOOLS.cancel,
        boundAgentId: agentId,
        description:
          'Cancel one of this session\'s child workers (by child_id). Terminal children are immutable. ' +
          'Cancellation is proof-aware: a session that cannot prove cessation stays non-terminal.',
        authorityManifest: authorityManifest('cancel-child-worker'),
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['child_id'],
          properties: {
            child_id: { type: 'string', description: 'The child id returned by request_child_worker.' },
            reason: { type: 'string', description: 'Optional reason recorded with the cancellation.' },
          },
        },
        execute: async (input) => {
          try {
            const fields = toolInput(input);
            const childId = stringField(fields, 'child_id');
            const child = this.opts.ledger.getChildWorker(childId);
            if (child === null || child.parentAgentId !== agentId) {
              throw new ChildWorkerRefusal('unknown_parent', 404, `child "${childId}" is not owned by this session`);
            }
            const record = await this.cancel(
              childId,
              typeof fields['reason'] === 'string' && fields['reason'].trim() !== ''
                ? fields['reason']
                : 'cancelled by the parent session',
            );
            if (record.resultState !== null) this.opts.ledger.recordChildResultsSeen(agentId, [record.id], 'cancel');
            return {
              text: JSON.stringify({ child_id: record.id, state: record.state, result_state: record.resultState }),
              details: { childId: record.id, state: record.state },
            };
          } catch (error) {
            return { text: failureText(error) };
          }
        },
      },
    ];
  }

  // ------------------------------------------------------------------
  // Admission
  // ------------------------------------------------------------------

  /**
   * Admit one logical child worker (idempotent). Validation is synchronous
   * up to the durable write, so no await can interleave a capability check
   * with admission. The returned record may be `queued` (waiting for its
   * lane/resident admission) or already replay an existing child; the run
   * is tracked in the background and its progress lands in the ledger.
   */
  request(input: ChildWorkerRequestInput): ChildWorkerAdmission {
    const fields = this.validate(input);
    const admission = this.opts.ledger.admitChildWorker({
      id: `child_${randomUUID()}`,
      parentAgentId: fields.parentAgentId,
      jobId: fields.jobId,
      purpose: fields.purpose,
      authority: fields.authority,
      task: fields.task,
      label: fields.label,
      idempotencyKey: fields.idempotencyKey,
    });
    if (!admission.idempotent) {
      this.start(admission.record);
    }
    return admission;
  }

  private start(record: ChildWorkerRecord): void {
    const task = this.run(record);
    const entry = this.live.get(record.id);
    if (entry !== undefined) entry.task = task;
    this.track(task);
  }

  /** Every field/precondition refusal names its failed precondition. */
  private validate(input: ChildWorkerRequestInput) {
    const require = (value: string | undefined, field: string): string => {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new ChildWorkerRefusal('invalid_request', 400, `${field} must be a non-empty string`);
      }
      return value;
    };
    const parentAgentId = require(input.parentAgentId, 'parent_agent_id');
    const jobId = require(input.jobId, 'job_id');
    const purpose = require(input.purpose, 'purpose');
    const task = require(input.task, 'task');
    const idempotencyKey = require(input.idempotencyKey, 'idempotency_key');
    if (purpose.length > CHILD_PURPOSE_MAX_CHARS) {
      throw new ChildWorkerRefusal(
        'invalid_request',
        400,
        `purpose exceeds ${CHILD_PURPOSE_MAX_CHARS} characters`,
      );
    }
    if (task.length > CHILD_TASK_MAX_CHARS) {
      throw new ChildWorkerRefusal(
        'invalid_request',
        400,
        `task exceeds ${CHILD_TASK_MAX_CHARS} characters (bounded task authority)`,
      );
    }
    if (idempotencyKey.length > CHILD_IDEMPOTENCY_KEY_MAX_CHARS) {
      throw new ChildWorkerRefusal(
        'invalid_request',
        400,
        `idempotency_key exceeds ${CHILD_IDEMPOTENCY_KEY_MAX_CHARS} characters`,
      );
    }
    if (input.authority !== 'read-only' && input.authority !== 'writer') {
      throw new ChildWorkerRefusal(
        'invalid_request',
        400,
        `authority must be 'read-only' or 'writer', got '${String(input.authority)}'`,
      );
    }
    // A replay of an already-admitted logical child is always answerable,
    // even if the parent has since stopped or expired — the admitted
    // request is immutable and exactly-once.
    const replay = this.opts.ledger
      .listChildWorkers({ parentAgentId })
      .some((child) => child.idempotencyKey === idempotencyKey);
    if (replay) {
      return { parentAgentId, jobId, purpose, task, authority: input.authority as ChildWorkerAuthority, idempotencyKey, label: input.label ?? null };
    }
    const parent = this.opts.ledger.getAgent(parentAgentId);
    if (parent === null) {
      throw new ChildWorkerRefusal(
        'unknown_parent',
        404,
        `unknown parent agent "${parentAgentId}" — no such session in the ledger`,
      );
    }
    if (parent.role !== 'minion') {
      throw new ChildWorkerRefusal(
        'parent_not_permitted',
        403,
        `parent agent "${parentAgentId}" has role "${parent.role}" — only minions may commission child workers`,
      );
    }
    if (parent.parentage === 'child' || parent.parentAgentId !== null) {
      throw new ChildWorkerRefusal(
        'nested_delegation',
        409,
        `parent agent "${parentAgentId}" is itself a child worker — children never spawn children`,
      );
    }
    if (parent.jobId === null) {
      throw new ChildWorkerRefusal(
        'parent_not_permitted',
        403,
        `parent agent "${parentAgentId}" has no job binding — a tracked child needs a parent lane`,
      );
    }
    if (parent.jobId !== jobId) {
      throw new ChildWorkerRefusal(
        'job_mismatch',
        409,
        `parent agent "${parentAgentId}" is bound to job "${parent.jobId}", not "${jobId}"`,
      );
    }
    const job = this.opts.ledger.getJob(jobId);
    if (job === null) {
      throw new ChildWorkerRefusal('invalid_request', 404, `unknown job "${jobId}"`);
    }
    // A child gets no blind package, no isolation rule and no blind-access
    // observation: its report would carry reads the reviewer may not make.
    if (isAdmittedBlind(this.opts.ledger, jobId)) {
      throw new ChildWorkerRefusal(
        'parent_not_permitted',
        403,
        `job "${jobId}" is an admitted blind review — a blind reviewer reads only its own input and commissions no child workers`,
      );
    }
    if (isJobTerminal(job.status)) {
      throw new ChildWorkerRefusal(
        'parent_expired',
        409,
        `job "${jobId}" is ${job.status} — an expired lane admits no fresh child worker`,
      );
    }
    // Issue #455: a parked lane is an explicit owner hold; its live turns
    // may not commission fresh producers while the hold stands.
    if (job.status === 'parked') {
      throw new ChildWorkerRefusal(
        'job_held',
        409,
        `job "${jobId}" is parked — an explicit owner hold admits no fresh child worker; resume the lane first`,
      );
    }
    if (parent.state === 'disposed' || parent.state === 'error') {
      throw new ChildWorkerRefusal(
        'parent_expired',
        409,
        `parent agent "${parentAgentId}" is ${parent.state} — a stopped session cannot commission workers`,
      );
    }
    const admittedChildren = this.opts.ledger.listChildWorkers({ parentAgentId });
    if (admittedChildren.length >= MAX_CHILDREN_PER_PARENT) {
      throw new ChildWorkerRefusal(
        'fanout_cap',
        429,
        `parent agent "${parentAgentId}" already admitted ${admittedChildren.length} children ` +
          `(cap ${MAX_CHILDREN_PER_PARENT}) — fanout is bounded`,
      );
    }
    // The parent's live job lane is the child's base; admission without it
    // cannot produce an honest lane, so refuse by precondition.
    const parentLane = this.opts.worktrees
      .listWorktrees({ jobId })
      .find((lane) => lane.kind === 'job' && lane.status === 'active');
    if (parentLane === undefined) {
      throw new ChildWorkerRefusal(
        'parent_lane_unavailable',
        409,
        `job "${jobId}" has no active parent lane — a child lane must base on a live parent lane`,
      );
    }
    // A child works in its own lane, a checkout of the parent's last
    // commit; a task that hands it the parent's lane path points it at a
    // tree it does not hold. Refused here, before any record, so the
    // parent can fix the task and retry with nothing spent.
    if (namesPath(task, parentLane.path)) {
      throw new ChildWorkerRefusal(
        'task_names_parent_lane',
        400,
        `the task names your own lane path "${parentLane.path}" — a child works in its own lane, ` +
          'a checkout of your last commit, and cannot see your lane or your uncommitted changes. ' +
          'Commit what the child must see, then give the task in words and repository-relative paths.',
      );
    }
    // Resident-capacity deadlock fence (review finding): a child is
    // admitted only when the shared pool has a free permit OR a reclaimable
    // idle minion; otherwise the parent gets the issue's named
    // budget/capacity refusal instead of an unsatisfiable queue (a parent
    // blocked on its child would otherwise hold the last seats forever).
    const probe = this.opts.residentProbe?.();
    if (probe !== undefined && probe.available < 1 && probe.reclaimable < 1) {
      throw new ChildWorkerRefusal(
        'budget',
        429,
        'resident worker capacity is fully occupied and no eligible idle minion can be reclaimed — ' +
          'retry once capacity frees (children consume the same [concurrency] max_workers pool)',
      );
    }
    return {
      parentAgentId,
      jobId,
      purpose,
      task,
      authority: input.authority as ChildWorkerAuthority,
      idempotencyKey,
      label: input.label ?? null,
    };
  }

  // ------------------------------------------------------------------
  // Run lifecycle
  // ------------------------------------------------------------------

  /** Revalidate parent/job/lane authority immediately before any start or
   * restart — admission-time checks alone cannot see a parent that stopped
   * while the child waited (issue #161 AC6). Returns a refusal reason. */
  private ineligibility(record: ChildWorkerRecord): string | null {
    const parent = this.opts.ledger.getAgent(record.parentAgentId);
    if (parent === null) return `parent agent "${record.parentAgentId}" no longer exists`;
    if (parent.parentage === 'child' || parent.parentAgentId !== null) {
      return `parent agent "${record.parentAgentId}" is itself a child worker`;
    }
    // A disposed OR errored parent has no live authority to delegate — an
    // `error` session may be dead or awaiting supervision, and neither can
    // own a new worker honestly.
    if (parent.state === 'disposed' || parent.state === 'error') {
      return `parent agent "${record.parentAgentId}" is ${parent.state}`;
    }
    const job = this.opts.ledger.getJob(record.jobId);
    if (job === null) return `job "${record.jobId}" no longer exists`;
    if (isJobTerminal(job.status)) return `job "${record.jobId}" is ${job.status} — the lane expired`;
    if (job.status === 'parked') return `job "${record.jobId}" is parked — an explicit owner hold admits no fresh child worker`;
    return null;
  }

  /**
   * The child worker's run: own lane → spawn (shared resident budget, FIFO)
   * → provider pacing → prompt → durable result → handle disposal. Every
   * failure path lands a terminal `error` result (never a fabricated
   * `done`); cancellation records `cancelled` only when cessation is
   * proven, else a named unproven-cessation error.
   */
  private async run(record: ChildWorkerRecord): Promise<void> {
    let lane: WorktreeLane | null = null;
    let handle: AgentHandle | null = null;
    let lease: { release(): void } | null = null;
    let residentRelease: (() => void) | null = null;
    let engineFailure: string | null = null;
    /** The session file this run's outcome refers to (the finally records
     * it even when the run failed before `markChildStarted`). */
    let resultRef: string | null = null;
    /** The child briefing was actually delivered to the model. */
    let delivered = false;
    const childController = new AbortController();
    const abortFromService = (): void => childController.abort();
    if (this.signal.aborted) childController.abort();
    else this.signal.addEventListener('abort', abortFromService, { once: true });
    const run: ChildRun = { controller: childController, handle: null, cancelReason: null, task: null };
    this.live.set(record.id, run);
    try {
      const preLane = this.ineligibility(record);
      if (preLane !== null) {
        engineFailure = preLane;
        return;
      }
      lane = await this.ensureLane(record, childController.signal);
      const assertHandoff = capturePortLaneHandoff(this.opts.worktrees, lane);
      if (this.opts.ledger.getChildWorker(record.id)?.state === 'queued') {
        this.opts.ledger.markChildAdmitted(record.id, { worktreeId: lane.id, branch: lane.branch });
      }
      // The lane creation awaited: revalidate before spending a session.
      const postLane = this.ineligibility(record);
      if (postLane !== null) {
        engineFailure = postLane;
        return;
      }
      const isReadOnly = record.authority === 'read-only';
      // The parent's task profile, read before any capacity is taken: a
      // record that cannot be read ends the child here, by name.
      const profile = this.opts.taskProfileFor?.(record.jobId) ?? null;
      // Spawn BEFORE provider pacing: the session waits for the resident
      // permit (a durable FIFO admission), and only then does it take a
      // scarce provider turn slot — a child blocked on capacity can never
      // hold the pacing pool hostage. Issue #161 round 2: the permit is
      // RESERVED up front through the budget, so two racing admissions can
      // never both act on one free-seat observation.
      if (this.opts.reserveResident !== undefined) {
        residentRelease = await this.opts.reserveResident(childController.signal);
      }
      try {
        assertHandoff();
        handle = await this.opts.spawner(
          'minion',
          {
            cwd: lane.path,
            agentId: record.id,
            // Surprise (d): a read-only child loads no code its lane
            // carries (project extensions, settings, hooks); a writer
            // child, which may run the lane's code anyway, is unchanged.
            ...(isReadOnly ? { roleTools: READ_ONLY_CHILD_TOOLS, untrustedLane: true as const } : {}),
            ...(profile === null ? {} : {
              runtimeId: profile.runtime, model: profile.model, thinkingLevel: profile.thinkingLevel, taskProfile: profile.profile,
            }),
            signal: childController.signal,
          },
          residentRelease ?? undefined,
        );
        residentRelease = null; // ownership passed to the spawned handle
      } catch (error) {
        residentRelease?.();
        residentRelease = null;
        throw error;
      }
      run.handle = handle;
      assertHandoff();
      resultRef = handle.sessionFile;
      // The admission row already carries the identity; bind the session
      // file and (idempotently) refresh the parent link.
      this.opts.ledger.registerAgent({
        id: handle.id,
        role: 'minion',
        label: record.label ?? `child of ${record.parentAgentId}`,
        jobId: record.jobId,
        sessionFile: handle.sessionFile,
        parentAgentId: record.parentAgentId,
      });
      assertHandoff();
      // Resident admission may have waited a long time: revalidate once
      // more before the model acts.
      const postAdmission = this.ineligibility(record);
      if (postAdmission !== null) {
        engineFailure = postAdmission;
        return;
      }
      if (this.opts.workerGate !== undefined) {
        lease = await this.opts.workerGate.acquireWorkerTurn({
          id: record.id,
          label: record.label ?? record.purpose,
          jobId: record.jobId,
          signal: childController.signal,
        });
      }
      if (run.cancelReason !== null || childController.signal.aborted || this.signal.aborted) {
        throw new Error(run.cancelReason ?? 'stopped before delivery');
      }
      // The pacing wait is asynchronous too: revalidate AFTER it, so a
      // parent/job that expired while the turn slot was queued fences the
      // child before any briefing is delivered.
      const postPacing = this.ineligibility(record);
      if (postPacing !== null) {
        engineFailure = postPacing;
        return;
      }
      const assistantBefore = countAssistantEntries(handle.sessionFile);
      if (assistantBefore === null) {
        engineFailure = 'the child transcript baseline is unreadable — refusing to anchor a report to an unknown suffix';
        return;
      }
      // The child is `active` only when its briefing is actually about to
      // be delivered (a pacing wait is still queued/admitted truth).
      this.opts.ledger.markChildStarted(record.id, { sessionFile: handle.sessionFile });
      this.log('info', 'child worker started', {
        child: record.id,
        agent: handle.id,
        parent: record.parentAgentId,
        job: record.jobId,
        authority: record.authority,
        lane: lane.path,
      });
      const briefing = renderChildBriefing({
        childId: record.id,
        parentAgentId: record.parentAgentId,
        jobId: record.jobId,
        purpose: record.purpose,
        authority: record.authority,
        task: record.task,
        worktreePath: lane.path,
        branch: lane.branch,
        baseSha: lane.sha,
      });
      assertHandoff();
      delivered = true;
      const verdict = await promptWithTerminalVerdict(handle, briefing);
      // Shutdown/cancel takes precedence over a late successful settle:
      // a stopped child never records `done`.
      if (run.cancelReason !== null || this.signal.aborted) {
        engineFailure = run.cancelReason ?? 'service stopped before the child settled';
        return;
      }
      // Release the turn slot BEFORE the settlement wait: the automatic
      // retry reacquires its own pacing admission.
      lease?.release();
      lease = null;
      const settlement = await settleRetries(
        this.opts.retrySettlement,
        handle.id,
        this.signal,
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (run.cancelReason !== null || this.signal.aborted) {
        engineFailure = run.cancelReason ?? 'service stopped before the child settled';
        return;
      }
      if (!settlement.ok) {
        if (!(settlement.error instanceof RetrySettlementUnavailableError)) throw settlement.error;
        const detail = String(settlement.error);
        engineFailure = `pacing settlement unavailable — internal error: ${detail.slice(0, 200)}`;
        return;
      }
      if (settlement.value === 'cancelled') {
        engineFailure = 'service stopped before the automatic retries settled';
        return;
      }
      if (settlement.value === 'exhausted' || settlement.value === 'superseded') {
        engineFailure = `automatic rate-limit retry ${settlement.value} — the child turn did not deliver`;
        this.log('warn', 'child worker did not survive its automatic retries', {
          child: record.id,
          agent: handle.id,
          disposition: settlement.value,
        });
        return;
      }
      const evidence = settlement.value === 'recovered' ? { ok: true, error: null } : verdict;
      if (!evidence.ok) {
        engineFailure = evidence.error ?? 'the child turn settled without positive completion evidence';
        this.log('warn', 'child worker errored', { child: record.id, agent: handle.id, error: evidence.error });
        return;
      }
      // Delivery truth (#160/#161): a clean turn must ALSO carry the
      // child's own final report; a successful turn without one is a named
      // result-collection failure, never a fully reported `done`.
      const summary = extractFinalReport(handle.sessionFile, assistantBefore);
      if (summary === null) {
        engineFailure = 'the child turn completed but no final report followed it in the transcript — transcript retained';
        this.log('warn', 'child worker completed without a collectable report', { child: record.id, agent: handle.id });
        return;
      }
      this.opts.ledger.recordChildResult(record.id, { state: 'done', summary, ref: handle.sessionFile });
      this.log('info', 'child worker completed', { child: record.id, agent: handle.id });
    } catch (error) {
      engineFailure = run.cancelReason !== null
        ? run.cancelReason
        : this.signal.aborted
          ? 'service stopped before the child settled'
          : String(error instanceof Error ? error.message : error);
      this.log('error', 'child worker run failed', { child: record.id, error: engineFailure });
    } finally {
      this.signal.removeEventListener('abort', abortFromService);
      lease?.release();
      let ceased = handle === null;
      if (handle !== null) {
        try {
          await handle.dispose();
        } catch (disposeError) {
          // The resident permit stays counted debt on an unproven dispose;
          // the failure is loud but never masks the recorded result.
          this.log('error', 'child worker dispose failed — resident permit retained as debt', {
            child: record.id,
            agent: handle.id,
            error: String(disposeError),
          });
        }
        // Cessation proof is adapter-owned (Option A, F60-P3): disposed health
        // is metadata, never proof. A missing/throwing/UNKNOWN answer keeps the
        // record non-terminal with durable stop/cleanup debt and its lane.
        ceased = adapterCessationEvidence(handle) === 'ceased';
      }
      // A recorded result is final. The cancelled path terminalizes ONLY
      // with proven cessation; an unproven stop stays NON-TERMINAL (the
      // session may still be live), records durable stop debt, and keeps
      // its live run so a later cancel can retry the proof-aware stop.
      try {
        const current = this.opts.ledger.getChildWorker(record.id);
        if (current !== null && current.resultState === null) {
          const cancelled = run.cancelReason !== null || this.signal.aborted;
          if (!ceased) {
            // The session may STILL be live (a failed/slow dispose, a
            // supervision interruption whose old handle did not cease): no
            // terminal result may be recorded, and no lane may be released.
            // The debt is durable and a later cancel retries the stop.
            this.opts.ledger.appendCustomEvent({
              kind: 'child.stop-unproven',
              agentId: handle?.id ?? null,
              jobId: record.jobId,
              payload: {
                childId: record.id,
                reason: run.cancelReason ?? engineFailure ?? 'child run ended without proven cessation',
                cancelled: run.cancelReason !== null || this.signal.aborted,
                health: safeHealthState(handle),
                note: 'cessation was not proven; the record stays non-terminal and the permit remains counted debt',
              },
            });
            this.log('warn', 'child stop could not prove cessation — record stays non-terminal', {
              child: record.id,
              health: safeHealthState(handle),
            });
          } else if (cancelled) {
            this.opts.ledger.recordChildResult(record.id, {
              state: 'cancelled',
              summary: engineFailure ?? run.cancelReason ?? 'cancelled',
              ref: current.resultRef ?? current.sessionFile ?? resultRef,
            });
          } else {
            this.opts.ledger.recordChildResult(record.id, {
              state: 'error',
              summary: engineFailure ?? 'the child run ended without a terminal outcome',
              ref: current.sessionFile ?? resultRef,
            });
          }
        }
      } catch (resultError) {
        this.log('error', 'child worker result write failed', {
          child: record.id,
          error: String(resultError),
        });
      }
      const terminal = this.opts.ledger.getChildWorker(record.id)?.resultState !== null;
      if (terminal && handle === null) {
        this.settleUnspawnedAgentRow(
          record,
          run.cancelReason !== null || this.signal.aborted,
          engineFailure ?? run.cancelReason ?? 'the child ended before its session started',
        );
      }
      // A terminal result with UNPROVEN cessation is still durable cleanup
      // debt: the work outcome is recorded (a successful turn is a
      // successful turn), but the process/lane ownership is not claimed
      // clean. Visible, retriable, never silently dropped.
      if (terminal && !ceased && handle !== null) {
        this.opts.ledger.appendCustomEvent({
          kind: 'child.cleanup-debt',
          agentId: handle.id,
          jobId: record.jobId,
          payload: {
            childId: record.id,
            health: safeHealthState(handle),
            note: 'terminal result recorded, but the session did not prove cessation — permit retained as debt and the lane is not released',
          },
        });
      }
      if (terminal) {
        // A recorded result is IMMUTABLE, but when cessation was NOT proven
        // the exact handle/lane ownership stays retained as cleanup debt so a
        // later attributable positive attestation can reconcile it exactly
        // once (F60-P3). Only a proven stop (or a gone handle) drops the live
        // entry here; `cancel` on a terminal record runs the proof-aware
        // reconciliation.
        if (ceased || handle === null) this.live.delete(record.id);
        else run.handle = handle;
      } else if (handle !== null) {
        run.handle = handle; // stop debt: keep the handle for a proof-aware retry
      }
      // Read-only children leave nothing behind: their detached lane is
      // swept once the run is terminal AND cessation is proven. A child
      // whose turn was never delivered (fenced, cancelled or aborted
      // before the prompt) has no deliverables either, whatever its
      // authority. Writer children that actually delivered keep their lane
      // (branch deliverables) — release stays an explicit owner action. An
      // UNPROVEN stop never releases the checkout: the session may still
      // own it.
      if (
        lane !== null &&
        ceased &&
        (record.authority === 'read-only' || !delivered) &&
        this.opts.ledger.getChildWorker(record.id)?.resultState !== null
      ) {
        await this.releaseLaneQuietly(record.id);
      }
    }
  }

  /**
   * A child admitted but ended before any session existed (an ineligible
   * parent, a lane or spawn failure, a cancel while queued) never reaches the
   * board engine's state taps, so the agent row written `spawning` at
   * admission would stay an open worker turn for good and fence its job
   * (#547). Move it out of the open states: `disposed` for a cancel, `error`
   * for a failure. Best effort and loud: the result is already recorded, and
   * the next boot's settlement of previous-process turns still catches a row
   * this write misses.
   */
  private settleUnspawnedAgentRow(record: ChildWorkerRecord, cancelled: boolean, reason: string): void {
    const agentId = record.agentId ?? record.id;
    try {
      const row = this.opts.ledger.getAgent(agentId);
      if (row === null || (row.state !== 'spawning' && row.state !== 'streaming')) return;
      if (cancelled) this.opts.ledger.setAgentState(agentId, 'disposed');
      else this.opts.ledger.setAgentState(agentId, 'error', reason);
    } catch (error) {
      this.log('error', 'child worker agent row could not be settled after a run that never spawned', {
        child: record.id,
        agent: agentId,
        error: String(error),
      });
    }
  }

  /**
   * Proof-aware LATE reconciliation of a finalized child's retained cleanup
   * debt (F60-P3). The recorded result is untouched (immutable); only the
   * retained lane/permit ownership is reconciled, exactly once, once the
   * adapter attests 'ceased'. A read-only child's detached lane is released;
   * a writer child's lane stays owner-managed (the delivered/undelivered
   * distinction is not re-derivable after finalization, so this stays
   * conservative). A no-op when nothing is retained or the stop is still
   * unproven — a cached failed/repeated rejection is never proof.
   */
  async reconcileCleanup(childId: string): Promise<void> {
    const run = this.live.get(childId);
    if (run === undefined) return;
    const handle = run.handle;
    if (handle === null) return;
    if (adapterCessationEvidence(handle) !== 'ceased') return;
    const record = this.opts.ledger.getChildWorker(childId);
    if (record === null || record.resultState === null) return; // terminal cleanup debt only
    // Exactly once: drop the retained ownership BEFORE the await so a
    // repeat/concurrent call cannot double-release.
    run.handle = null;
    this.live.delete(childId);
    this.opts.ledger.appendCustomEvent({
      kind: 'child.cleanup-reconciled',
      agentId: handle.id,
      jobId: record.jobId,
      payload: {
        childId,
        note: 'adapter attested cessation — retained cleanup debt reconciled exactly once',
      },
    });
    if (record.authority === 'read-only') await this.releaseLaneQuietly(childId);
  }

  /** Reuse a lane that survived a restart; otherwise create the child
   * worker's own lane at the parent lane's current HEAD. A writer child's
   * new lane first waits at the disk floor (#427 PR 3), as a job lane does,
   * until its own cancel or the service's stop; its queue note goes on the
   * child's record (`child.note`), never over the parent job's note. A
   * read-only child's lane does not wait (it holds no work). */
  private async ensureLane(record: ChildWorkerRecord, signal: AbortSignal): Promise<WorktreeLane> {
    const existing = this.opts.worktrees.getWorktree(record.id);
    if (existing !== null && existing.status !== 'swept') { capturePortLaneHandoff(this.opts.worktrees, existing)(); return existing; }
    let admission: FloorAdmission | null = null;
    if (record.authority === 'writer' && this.opts.diskFloor !== undefined) {
      const note = (text: string): void => {
        this.opts.ledger.appendCustomEvent({ kind: 'child.note', jobId: record.jobId, payload: { childId: record.id, note: text } });
      };
      let floorQueued = false;
      admission = await this.opts.diskFloor.admitLane({
        id: record.id,
        label: record.label ?? record.purpose,
        jobId: record.jobId,
        signal,
        queued: (info) => {
          floorQueued = true;
          note(info.reason);
        },
      });
      if (floorQueued) note(`disk floor: admitted after ${admission.waitedMs} ms queue wait`);
    }
    try {
      if (admission !== null && signal.aborted) throw new Error('stopped while the lane waited at the disk floor');
      const parentLane = this.opts.worktrees
        .listWorktrees({ jobId: record.jobId })
        .find((lane) => lane.kind === 'job' && lane.status === 'active');
      if (parentLane === undefined) {
        throw new Error(
          `job "${record.jobId}" has no active parent lane — a child lane must base on a live parent lane`,
        );
      }
      capturePortLaneHandoff(this.opts.worktrees, parentLane)();
      return await this.opts.worktrees.createChildWorktree({
        repoPath: parentLane.repoPath,
        jobId: record.jobId,
        childId: record.id,
        parentPath: parentLane.path,
        authority: record.authority,
      });
    } finally {
      // A lane the floor admitted holds the next waiter back until it is made.
      admission?.done();
    }
  }

  private async releaseLaneQuietly(worktreeId: string): Promise<void> {
    try {
      // Deliberate classification: this releases a child lane (kind child,
      // id = child id), never the job's primary lane. The independent
      // sweep-ack preservation promise guards a primary job lane only.
      const result = await this.opts.worktrees.release({ worktreeId });
      if (result.status === 'paused') {
        this.log('warn', 'child lane release paused on live processes — ask recorded', {
          child: worktreeId,
        });
      }
    } catch (error) {
      this.log('error', 'child lane release failed — lane retained for a later sweep', {
        child: worktreeId,
        error: String(error),
      });
    }
  }

  /**
   * Cancel a child worker (owner stop or parent cancellation). Awaiting
   * THIS call resolves after the run's proof-aware finalization: `cancelled`
   * is recorded ONLY when cessation is proven; an unproven stop returns the
   * still-non-terminal record (durable `child.stop-unproven` debt), and a
   * later cancel retries the disposal. A terminal child is immutable.
   */
  async cancel(childId: string, reason: string): Promise<ChildWorkerRecord> {
    const record = this.opts.ledger.getChildWorker(childId);
    if (record === null) {
      throw new RecordNotFound(`child worker "${childId}" not found`);
    }
    if (record.resultState !== null) {
      // A terminal result stays immutable; a retained cleanup debt is
      // reconciled proof-aware exactly once before answering (F60-P3).
      await this.reconcileCleanup(childId);
      return this.opts.ledger.getChildWorker(childId) as ChildWorkerRecord;
    }
    const run = this.live.get(childId);
    if (run === undefined) {
      // No live run (not started yet, or already finalized): record the
      // cancellation; a not-yet-started run's revalidation sees the
      // terminal record before it can deliver anything.
      return this.opts.ledger.cancelChildWorker(childId, { reason });
    }
    run.cancelReason = reason;
    run.controller.abort();
    if (run.handle !== null) {
      try {
        await run.handle.dispose();
      } catch (error) {
        this.log('error', 'cancelled child dispose failed — permit retained as debt', {
          child: childId,
          error: String(error),
        });
      }
    }
    if (run.task !== null) await run.task;
    // Only the run's own finalizer terminalizes: an unproven stop stays
    // non-terminal, and the caller sees that honestly.
    return this.opts.ledger.getChildWorker(childId) as ChildWorkerRecord;
  }

  /**
   * Boot reconciliation (issue #161 edge case: service restarts between
   * admission and result). A child that never bound a session is re-run
   * under the same identity (only when its parent/job are still usable); a
   * child that had a live session is terminally failed with the honest
   * reason, and its read-only lane is swept through the preserve-first
   * release path — never a fabricated `done`, never a leaked detached lane.
   */
  reconcileOnBoot(): { resumed: number; failed: number } {
    let resumed = 0;
    let failed = 0;
    for (const record of this.opts.ledger.listChildWorkers()) {
      if (record.resultState !== null) {
        // A terminal record may still own a live read-only lane (crash
        // between the result write and the release in `run`'s finally).
        if (record.authority === 'read-only') {
          void this.releaseLaneQuietly(record.id);
        }
        continue;
      }
      if (record.sessionFile === null) {
        const reason = this.ineligibility(record);
        if (reason === null) {
          resumed += 1;
          this.start(record);
        } else {
          failed += 1;
          this.opts.ledger.recordChildResult(record.id, {
            state: 'error',
            summary: `service restarted before the child started, and it is no longer eligible: ${reason}`,
            ref: null,
          });
          if (record.authority === 'read-only') void this.releaseLaneQuietly(record.id);
        }
        continue;
      }
      failed += 1;
      this.opts.ledger.recordChildResult(record.id, {
        state: 'error',
        summary: 'service restarted while the child was running — the session did not complete; transcript retained for inspection',
        ref: record.sessionFile,
      });
      if (record.authority === 'read-only') void this.releaseLaneQuietly(record.id);
    }
    return { resumed, failed };
  }

  /**
   * The supervisor's late-bound restart policy for a child agent: a child
   * is ALWAYS restarted in its own lane with its bounded tool authority
   * (never the default cwd/full minion set). When the lane is gone or the
   * parent/job expired, the restart is refused and the child terminalizes
   * honestly.
   */
  restartPolicy(agentId: string, role: string): ChildRestartPolicy | undefined {
    if (role !== 'minion') return undefined;
    const record = this.opts.ledger.childWorkerByAgent(agentId);
    if (record === null) return this.parentRestartPolicy(agentId);
    if (record.resultState !== null) return { refuse: `child worker "${record.id}" is already terminal` };
    // SETTLED DECISION (issue #161 review round 2): a tracked child is a
    // SINGLE-RUN logical worker. A supervision restart would create a
    // second live session under one logical-child result, with two writers
    // to the same lane and no owner for the restarted turn's outcome — so
    // the restart is refused and the child terminalizes honestly (stopped,
    // with the reason recorded); the parent requests a NEW child instead.
    // The supervisor's breaker/stop/ownership still apply in full.
    const reason = this.ineligibility(record) ?? 'child workers are single-run; a replacement session would duplicate the logical child';
    // A restart refusal is NOT a terminal result: the old handle may still
    // be live (the supervisor disposes before consulting policy, and that
    // disposal can fail). The child's own run finalizer owns terminalization
    // — with proven cessation, or non-terminal debt when unproven.
    this.opts.ledger.appendCustomEvent({
      kind: 'child.restart-refused',
      agentId,
      jobId: record.jobId,
      payload: { childId: record.id, reason },
    });
    return { refuse: reason };
  }

  /** A top-level minion's supervision restart is offered its child-worker
   * tools again, bound to its id, as its dispatch and re-briefs are. The
   * restart's identity is left exactly as it was before #161's fix: no id is
   * pinned here, so the registry wires the tools only when the restarted
   * session holds this id (a resume of the recorded session, on pi) and
   * otherwise leaves them out. A blind reviewer, or a minion with no job, is
   * offered none, as at dispatch. */
  private parentRestartPolicy(agentId: string): ChildRestartPolicy | undefined {
    const agent = this.opts.ledger.getAgent(agentId);
    if (agent === null || agent.role !== 'minion' || agent.parentage === 'child' || agent.parentAgentId !== null || agent.jobId === null) {
      return undefined;
    }
    if (isAdmittedBlind(this.opts.ledger, agent.jobId)) return undefined;
    return { options: { nativeTools: this.parentTools(agentId) } };
  }

  private track(promise: Promise<unknown>): void {
    this.inFlight.add(promise);
    void promise
      .catch((error: unknown) => {
        this.log('error', 'child worker task crashed outside its contained run', {
          error: String(error),
        });
      })
      .finally(() => this.inFlight.delete(promise));
  }

  /** Service shutdown: abort queued/running admissions, dispose live child
   * handles (so no prompt outlives the service), then wait (bounded) for
   * the tracked runs to land their terminal records. */
  async dispose(): Promise<void> {
    this.controller.abort();
    const disposals: Promise<void>[] = [];
    for (const run of this.live.values()) {
      run.cancelReason ??= 'service stopped before the child settled';
      run.controller.abort();
      if (run.handle !== null) {
        disposals.push(run.handle.dispose().catch((error: unknown) => {
          this.log('error', 'child dispose during shutdown failed — permit retained as debt', {
            error: String(error),
          });
        }));
      }
    }
    const pending = [...this.inFlight, ...disposals];
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        // Stays inside the service's 5 s shutdown force-exit window: the
        // registry's own dispose still owns the handles past this bound,
        // and unproven stops stay non-terminal (never a false finished).
        const timer = setTimeout(resolve, 3_000);
        timer.unref?.();
      }),
    ]);
  }
}

function safeHealthState(handle: AgentHandle | null): string {
  if (handle === null) return 'disposed';
  try {
    return handle.health().state;
  } catch {
    return 'unknown';
  }
}

/** Map a child admission failure onto the HTTP surface. Ledger conflicts
 * (idempotency-key reuse with a different payload, nested/terminal
 * refusals that raced) are 409s with their own code; everything else is
 * the refusal it already is. */
export function childRefusalStatus(error: unknown): { status: number; code: string; detail: string } | null {
  if (error instanceof ChildWorkerRefusal) {
    return { status: error.status, code: error.code, detail: error.message };
  }
  if (error instanceof ChildWorkerConflictError) {
    return { status: 409, code: 'idempotency_conflict', detail: error.message };
  }
  if (error instanceof RecordNotFound) {
    return { status: 404, code: 'not_found', detail: error.message };
  }
  return null;
}
