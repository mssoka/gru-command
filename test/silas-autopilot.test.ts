import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LedgerApi } from '../src/ledger/api.js';
import { LIVE_DIRECTIVE_STATES } from '../src/ledger/directives.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  AUTOPILOT_DECISION_EVENT,
  canonicalJson,
  AUTOPILOT_SOURCE,
  autopilotRuleMode,
  HOST_WIDE_LOOKUP_FAILURES,
  PR_LOOKUP_FAILURE_REASONS,
  runSilasAutopilot,
  type AutopilotLedger,
  type SilasAutopilotOps,
} from '../src/dispatch/silas-autopilot.js';
import { DEFAULT_SILAS_AUTOPILOT_CONFIG, DEFAULT_SILAS_CONFIG, loadConfig } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { RELEASE_RETRY_MS } from '../src/maintenance/disk.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { WorktreeManager, type TreeProcess } from '../src/worktrees/manager.js';
import { STOP_AND_SWEEP_OPTION, SWEEP_PAUSED_KIND_PREFIX } from '../src/worktrees/sweep-card.js';
import { postSweepPausedCard } from '../src/worktrees/sweep-decisions.js';
import { BranchBusyError } from '../src/dispatch/branch-idle.js';
import { AutopilotAdmissionRefusedError, createSilasAutopilotOps, type SilasAutopilotOpsDeps } from '../src/dispatch/silas-autopilot-ops.js';
import { glabDiscoveryRunner, readGitLabDeliveredPrs, type GitLabDeliveredPrDeps, type GitLabDeliveredPrInput } from '../src/dispatch/gitlab-delivered-pr.js';
import { defaultGhRunner, GhCliApi, GhRateLimitedError, type GhCommandResult, type GhCommandRunner, type RepoRef } from '../src/dispatch/github-poll.js';
import { composeDeterministicPass, createSilasAutopilotHook } from '../src/dispatch/silas-autopilot-pass.js';
import { ReviewInProgressError, ReviewSupersessionUnconfirmedError, WaveRunner } from '../src/dispatch/perkins.js';
import { parseRepoRemote, preflightFailure } from '../src/dispatch/review-path.js';
import { SILAS_AUTOPILOT_RULE_IDS } from '../src/dispatch/silas-rules.js';
import { DispatchService, type AgentSpawner } from '../src/dispatch/service.js';
import { SilasDriver } from '../src/dispatch/silas-driver.js';
import { PacingGate } from '../src/runtime/pacing.js';
import type { WorktreeSweepResult } from '../src/dispatch/worktree-port.js';
import type { AgentCapabilities, AgentHandle } from '../src/runtime/types.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { withNativeDirectiveFixture } from './helpers/directive-native-fixture.js';
import { GitReviewPort } from './helpers/git-review-port.js';
import { nativeSeams } from './helpers/silas-native-seams.js';
import { ProviderPolicyStoppedError } from '../src/dispatch/fix-directive.js';
import { attachBareOrigin, makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import type { SilasAutopilotConfig } from '../src/config.js';
import {
  computeSilasDigest,
  consolidatedBlockersFor,
  type ConflictingPrRow,
  type DeliveredWithoutPrRow,
  type DigestRecurringBlocker,
  type PrWithoutReviewRow,
  type ReleaseEligibleRow,
  type SilasOpsDigest,
  type VerdictAwaitingDirectiveRow,
  type VerificationFailureRow,
} from '../src/dispatch/silas-driver.js';

/**
 * The Silas autopilot (issue #243). The rule-hit / rule-miss pair for every
 * family, the mode matrix (`off` / `dry-run` / `enforce`), and the receipt
 * provenance the ops binding writes.
 *
 * The digest is built by hand — the autopilot consumes rows, and a digest
 * row is exactly what these tests must hand it — while the ledger port is a
 * faithful, explicitly-driven fake so the fence reads under test are the
 * ones the production port performs.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------
// Ledger fake (the AutopilotLedger surface, explicitly driven)
// ------------------------------------------------------------------

interface FakeEvent {
  seq: number;
  kind: string;
  jobId: string | null;
  payload: Record<string, unknown>;
}

interface FakeLedgerState {
  jobs: Map<string, { id: string; status: string; prUrl: string | null }>;
  events: FakeEvent[];
  rounds: Map<string, { id: string; jobId: string; targetRef: string; status: string }>;
  directives: Map<string, { state: string }>;
  liveDirectiveJobs: string[];
  pendingRebriefJobs: string[];
  recoveryHoldJobs: string[];
  unsettledVerificationJobs: string[];
  /** #680 M1: open provider policy stops by job. */
  policyStops: Map<string, { agentId: string; stopSeq: number }>;
  pendingRevisionJobs: string[];
  correctiveDebtJobs: string[];
  /** Active decision rows (issue #218): (subject, signal, basis) coverage. */
  heldDecisions: { id: string; subject: string; signal: string; basis: string | null }[];
  /** Durable FAILED directive requests, with their stored payload JSON
   * (issue #243 R2-H6: the conflict cutoff reads these, not sent receipts). */
  failedDirectives: { jobId: string; requestId: string; payload: string; abandonedAt?: string; updatedAt?: string }[];
}

class FakeLedger {
  readonly state: FakeLedgerState = {
    jobs: new Map(),
    events: [],
    rounds: new Map(),
    directives: new Map(),
    liveDirectiveJobs: [],
    pendingRebriefJobs: [],
    recoveryHoldJobs: [],
    unsettledVerificationJobs: [],
    policyStops: new Map(),
    pendingRevisionJobs: [],
    correctiveDebtJobs: [],
    heldDecisions: [],
    failedDirectives: [],
  };

  private seq = 0;

  job(id: string, status = 'delivered', prUrl: string | null = null): this {
    this.state.jobs.set(id, { id, status, prUrl });
    return this;
  }

  round(id: string, jobId: string, targetRef: string, status = 'aborted'): this {
    this.state.rounds.set(id, { id, jobId, targetRef, status });
    return this;
  }

  record(jobId: string | null, kind: string, payload: Record<string, unknown> = {}): FakeEvent {
    const event: FakeEvent = { seq: (this.seq += 1), kind, jobId, payload };
    this.state.events.push(event);
    return event;
  }

  get port(): AutopilotLedger {
    return this as unknown as AutopilotLedger;
  }

  decisions(): FakeEvent[] {
    return this.state.events.filter((event) => event.kind === AUTOPILOT_DECISION_EVENT);
  }

  appendCustomEvent(input: { kind: string; jobId?: string; payload?: Record<string, unknown> }): { seq: number } {
    const event = this.record(input.jobId ?? null, input.kind, input.payload ?? {});
    return { seq: event.seq };
  }

  getJob(id: string): { id: string; status: string; prUrl: string | null } | null {
    return this.state.jobs.get(id) ?? null;
  }

  getRound(id: string): { id: string; jobId: string; targetRef: string; status: string } | null {
    return this.state.rounds.get(id) ?? null;
  }

  latestJobEvent(jobId: string, kind: string): FakeEvent | null {
    const matching = this.state.events.filter((event) => event.jobId === jobId && event.kind === kind);
    return matching[matching.length - 1] ?? null;
  }

  getDirective(requestId: string): { state: string } | null {
    return this.state.directives.get(requestId) ?? null;
  }

  /** The newest event of a kind whose payload field equals the value. */
  latestJobEventByPayloadField(jobId: string, kind: string, field: string, value: string): FakeEvent | null {
    return [...this.state.events].reverse().find((event) => event.jobId === jobId && event.kind === kind &&
      (event.payload as Record<string, unknown> | undefined)?.[field] === value) ?? null;
  }

  /** Newest first and capped, exactly like the real ledger's query. */
  listJobEventsByKinds(jobId: string, kinds: readonly string[], opts: { limit?: number } = {}): FakeEvent[] {
    return this.state.events
      .filter((event) => event.jobId === jobId && kinds.includes(event.kind))
      .reverse()
      .slice(0, opts.limit ?? 200);
  }

  listPendingRebriefs(opts: { jobId?: string } = {}): readonly unknown[] {
    const jobs = opts.jobId === undefined ? this.state.pendingRebriefJobs : this.state.pendingRebriefJobs.filter((id) => id === opts.jobId);
    return jobs.map((jobId) => ({ jobId }));
  }

  listPendingDirectives(input: { jobId: string; states?: readonly string[]; limit?: number; cursor?: string }): readonly {
    jobId: string;
    requestId: string;
    payload: string;
    abandonedAt: string | null;
  }[] {
    if (input.states?.includes('failed') === true) {
      // Request-id sort + cursor + cap, exactly like the real ledger, so a
      // paging regression is observable (issue #243 F-M3).
      const sorted = this.state.failedDirectives
        .filter((record) => record.jobId === input.jobId)
        .sort((left, right) => left.requestId.localeCompare(right.requestId))
        .filter((record) => input.cursor === undefined || record.requestId > input.cursor)
        .map((record) => ({ jobId: record.jobId, requestId: record.requestId, payload: record.payload, abandonedAt: record.abandonedAt ?? null,
          updatedAt: record.updatedAt ?? new Date(0).toISOString() }));
      const limit = input.limit ?? 200;
      return sorted.slice(0, limit);
    }
    return this.state.liveDirectiveJobs.includes(input.jobId)
      ? [{ jobId: input.jobId, requestId: `${input.jobId}-live`, payload: '{}', abandonedAt: null }]
      : [];
  }

  hasOpenDirectiveRecoveryHold(jobId: string): boolean {
    return this.state.recoveryHoldJobs.includes(jobId);
  }

  hasUnsettledVerificationRun(jobId: string): boolean {
    return this.state.unsettledVerificationJobs.includes(jobId);
  }

  workRevisionState(jobId: string): { required: number; delivered: number } {
    return { required: this.state.pendingRevisionJobs.includes(jobId) ? 1 : 0, delivered: 0 };
  }

  correctiveVerificationDebt(jobId: string): { revision: number; head: string | null } | null {
    return this.state.correctiveDebtJobs.includes(jobId) ? { revision: 1, head: null } : null;
  }

  openPolicyStop(jobId: string): { agentId: string; stopSeq: number } | null {
    return this.state.policyStops.get(jobId) ?? null;
  }

  /** No lane rows: a paused lane is driven on the real ledger. */
  listWorktrees(): readonly never[] {
    return [];
  }

  /** The fake coverage rows above model only the generic trigger query. */
  findDurableSweepAckDecision(): null {
    return null;
  }

  coveringDecision(opts: { subject: string; signal: string; basis: string }): { id: string } | null {
    const held = this.state.heldDecisions.find(
      (decision) =>
        decision.subject === opts.subject &&
        decision.signal === opts.signal &&
        (decision.basis === null || decision.basis === opts.basis),
    );
    return held === undefined ? null : { id: held.id };
  }
}

// ------------------------------------------------------------------
// Ops fake (records the calls the production binding would make)
// ------------------------------------------------------------------

interface RecordedCall {
  readonly method: keyof SilasAutopilotOps;
  readonly input: Record<string, unknown>;
}

function fakeOps(overrides: Partial<SilasAutopilotOps> = {}): { ops: SilasAutopilotOps; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const recorded = <K extends keyof SilasAutopilotOps>(method: K, fallback: SilasAutopilotOps[K]): SilasAutopilotOps[K] =>
    (async (input: Record<string, unknown>) => {
      calls.push({ method, input: { ...input } });
      return (overrides[method] ?? fallback)(input as never);
    }) as SilasAutopilotOps[K];
  const noop = async (): Promise<void> => {};
  return {
    ops: {
      listOpenPrsForHead: recorded('listOpenPrsForHead', (async () => ({ kind: 'found', pulls: [] })) as SilasAutopilotOps['listOpenPrsForHead']),
      registerPr: recorded('registerPr', noop as SilasAutopilotOps['registerPr']),
      triggerReview: recorded('triggerReview', noop as SilasAutopilotOps['triggerReview']),
      sendDirective: recorded('sendDirective', noop as SilasAutopilotOps['sendDirective']),
      sendRebrief: recorded('sendRebrief', noop as SilasAutopilotOps['sendRebrief']),
      releaseLane: recorded('releaseLane', noop as SilasAutopilotOps['releaseLane']),
      escalatePolicyStoppedLane: ((input: Record<string, unknown>) => {
        calls.push({ method: 'escalatePolicyStoppedLane', input: { ...input } });
        (overrides.escalatePolicyStoppedLane ?? ((): void => {}))(input as never);
      }) as SilasAutopilotOps['escalatePolicyStoppedLane'],
    },
    calls,
  };
}

// ------------------------------------------------------------------
// Digest builders
// ------------------------------------------------------------------

function blocker(overrides: Partial<DigestRecurringBlocker> = {}): DigestRecurringBlocker {
  return {
    category: 'correctness',
    title: 'The gate is skipped on retry',
    location: 'src/dispatch/gate.ts:42',
    recommendedFix: 'Re-check the guard before the retry path',
    fingerprint: 'correctness::src/dispatch/gate.ts::the gate is skipped on retry',
    consecutiveRounds: 2,
    advice: 'directive',
    ...overrides,
  };
}

function digest(partial: Partial<SilasOpsDigest> = {}): SilasOpsDigest {
  return {
    computedAt: '2026-10-13T00:00:00.000Z',
    trigger: 'sweep',
    deliveredWithoutPr: [],
    prWithoutReview: [],
    verdictsAwaitingDirective: [],
    stalledWorking: [],
    minionErrors: [],
    verificationFailures: [],
    verificationWaits: [],
    providerRecoveryPending: [],
    conflictingPrs: [],
    releaseEligible: [],
    revisionContinuations: [],
    verificationsOwed: [],
    currentInspections: [],
    ...partial,
  };
}

function verdictRow(overrides: Partial<VerdictAwaitingDirectiveRow> = {}): VerdictAwaitingDirectiveRow {
  return {
    jobId: 'job-verdict',
    repo: 'gru-command',
    roundId: 'round-1',
    roundSeq: 1,
    verdict: 'changes-requested',
    blockerCount: 1,
    blockersNote: null,
    recurringBlockers: [blocker()],
    ...overrides,
  };
}

function verificationRow(overrides: Partial<VerificationFailureRow> = {}): VerificationFailureRow {
  return {
    jobId: 'job-verify',
    repo: 'gru-command',
    scope: 'unit',
    runId: 'run-9',
    head: 'a'.repeat(40),
    at: '2026-10-13T00:00:00.000Z',
    detail: 'exit status 1',
    ...overrides,
  };
}

function conflictRow(overrides: Partial<ConflictingPrRow> = {}): ConflictingPrRow {
  return {
    jobId: 'job-conflict',
    repo: 'gru-command',
    branch: 'gru/job-conflict',
    prNumber: 42,
    prUrl: 'https://github.com/mssoka/gru-command/pull/42',
    headSha: 'b'.repeat(40),
    firstSeenAt: '2026-10-13T00:00:00.000Z',
    ...overrides,
  };
}

function prWithoutReviewRow(overrides: Partial<PrWithoutReviewRow> = {}): PrWithoutReviewRow {
  return {
    jobId: 'job-review',
    repo: 'gru-command',
    prUrl: 'https://github.com/mssoka/gru-command/pull/7',
    priorRounds: 0,
    ...overrides,
  };
}

function releaseRow(overrides: Partial<ReleaseEligibleRow> = {}): ReleaseEligibleRow {
  return { jobId: 'job-release', repo: 'gru-command', status: 'done', branch: 'gru/job-release', ...overrides };
}

function deliveredRow(overrides: Partial<DeliveredWithoutPrRow> = {}): DeliveredWithoutPrRow {
  return {
    jobId: 'job-delivered',
    repo: 'gru-command',
    branch: 'gru/job-delivered',
    lanePath: '/tmp/lane/job-delivered',
    minionSessionFile: null,
    deliveredAt: '2026-10-13T00:00:00.000Z',
    abortedRounds: 0,
    ...overrides,
  };
}

const enabled = (
  rules: SilasAutopilotConfig['rules'] = {},
  defaultMode: NonNullable<SilasAutopilotConfig['defaultMode']> = 'dry-run',
): SilasAutopilotConfig => ({ enabled: true, defaultMode, rules });

// ------------------------------------------------------------------
// The mode matrix
// ------------------------------------------------------------------

describe('autopilot mode resolution (kill switch + per-family modes)', () => {
  it('defaults every family to dry-run, and honors an explicit off/enforce', () => {
    expect(autopilotRuleMode(enabled(), 'sweep-ack')).toBe('dry-run');
    expect(autopilotRuleMode(enabled({ 'sweep-ack': 'off' }), 'sweep-ack')).toBe('off');
    expect(autopilotRuleMode(enabled({ 'sweep-ack': 'enforce' }), 'sweep-ack')).toBe('enforce');
  });

  // Issue #443: `default_mode` is the fallback for every unlisted family.
  it('applies default_mode to unlisted families, while a per-family entry wins', () => {
    expect(autopilotRuleMode(enabled({}, 'enforce'), 'sweep-ack')).toBe('enforce');
    expect(autopilotRuleMode(enabled({}, 'enforce'), 'pr-review-trigger')).toBe('enforce');
    expect(autopilotRuleMode(enabled({ 'sweep-ack': 'dry-run' }, 'enforce'), 'sweep-ack')).toBe('dry-run');
    expect(autopilotRuleMode(enabled({ 'sweep-ack': 'off' }, 'enforce'), 'sweep-ack')).toBe('off');
  });

  it('applies default_mode to the seven families without a built-in mode when no rules are configured', () => {
    const followers = SILAS_AUTOPILOT_RULE_IDS.filter((ruleId) => ruleId !== 'verification-repair');
    expect(followers).toHaveLength(7);
    for (const ruleId of followers) {
      expect(autopilotRuleMode(enabled({}, 'enforce'), ruleId)).toBe('enforce');
      expect(autopilotRuleMode(enabled({}, 'off'), ruleId)).toBe('off');
    }
    expect(autopilotRuleMode(enabled({}, 'enforce'), 'verification-repair')).toBe('off');
  });

  it('a disabled autopilot records nothing and calls nothing', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: { enabled: false, defaultMode: 'enforce', rules: { 'sweep-ack': 'enforce' } },
      ledger: ledger.port,
      ops,
    });
    expect(result.enabled).toBe(false);
    expect(result.decisions).toBe(0);
    expect(ledger.decisions()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('off records no decision and makes no call; dry-run records but makes no call', async () => {
    const offLedger = new FakeLedger().job('job-release', 'done');
    const off = fakeOps();
    const offResult = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'off' }),
      ledger: offLedger.port,
      ops: off.ops,
    });
    expect(offResult.refusals).toBe(0);
    expect(offResult.decisions).toBe(0);
    expect(offLedger.decisions()).toEqual([]);
    expect(off.calls).toEqual([]);

    const dryLedger = new FakeLedger().job('job-release', 'done');
    const dry = fakeOps();
    const dryResult = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled(),
      ledger: dryLedger.port,
      ops: dry.ops,
    });
    expect(dryResult.decisions).toBe(1);
    expect(dryResult.enforced).toBe(0);
    expect(dry.calls).toEqual([]);
    expect(dryLedger.decisions()).toHaveLength(1);
    expect(dryLedger.decisions()[0]?.payload).toEqual({
      rule_id: 'sweep-ack',
      job: 'job-release',
      action: 'release-lane',
      would_call: {
        endpoint: 'POST /api/dispatch/release',
        job_id: 'job-release',
        rule_id: 'sweep-ack',
        // Issue #243 R2-H1: the row's #218 coverage identity rides the
        // decision so the ops mutation boundary can re-prove it.
        hold_signal: 'sweep-ack',
        hold_basis: 'status:done',
      },
      mode: 'dry-run',
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
  });

  it('records a persisting row decision ONCE per (rule, job, fingerprint); a changed decision records anew (#369)', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const ops = fakeOps();
    const pass = (mode?: 'enforce') => runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: mode === undefined ? enabled() : enabled({ 'sweep-ack': mode }),
      ledger: ledger.port,
      ops: ops.ops,
    });
    // The same unchanged row across three passes is ONE decision event...
    for (let index = 0; index < 3; index += 1) expect((await pass()).decisions).toBe(1);
    expect(ledger.decisions()).toHaveLength(1);
    // ...while a changed decision (here the family's mode) records anew.
    await pass('enforce');
    expect(ledger.decisions()).toHaveLength(2);
    expect(ledger.decisions().map((event) => (event.payload as { mode: string }).mode)).toEqual(['dry-run', 'enforce']);
    // Another job's decision for the same rule never masks this one.
    ledger.job('job-other', 'done');
    await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow({ jobId: 'job-other' })] }),
      config: enabled(), ledger: ledger.port, ops: ops.ops,
    });
    expect(ledger.decisions().filter((event) => event.jobId === 'job-other')).toHaveLength(1);
  });

  it('a rule\'s last decision is found past any number of other rules\' decisions on the job (#369)', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-release', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    const ops = fakeOps();
    const pass = () => runSilasAutopilot({ digest: digest({ releaseEligible: [releaseRow()] }), config: enabled(), ledger, ops: ops.ops });
    const ruleDecisions = () => ledger.listJobEventsByKinds(job.id, [AUTOPILOT_DECISION_EVENT], { limit: 1000 })
      .filter((event) => (event.payload as { rule_id?: string }).rule_id === 'sweep-ack');
    await pass();
    expect(ruleDecisions()).toHaveLength(1);
    // More decisions from another rule than any fixed newest-N window holds.
    for (let index = 0; index < 300; index += 1) {
      ledger.appendCustomEvent({ kind: AUTOPILOT_DECISION_EVENT, jobId: job.id, payload: { rule_id: 'pr-review-trigger', job: job.id, action: 'noop', would_call: { index }, mode: 'dry-run' } });
    }
    await pass();
    expect(ruleDecisions()).toHaveLength(1);
    expect(() => ledger.latestJobEventByPayloadField(job.id, AUTOPILOT_DECISION_EVENT, "rule_id') OR 1=1 --", 'x')).toThrow(/not a plain snake_case payload field/u);
  });

  it('canonical JSON sorts keys at every depth and serializes values as JSON.stringify does (#369)', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: 'é' } })).toBe('{"a":{"c":"é","d":[3,{"x":2,"y":1}]},"b":1}');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    const when = new Date('2026-10-16T00:00:00.000Z');
    expect(canonicalJson({ when })).toBe(JSON.stringify({ when }));
    expect(canonicalJson({ gone: undefined, fn: () => 1, kept: null })).toBe('{"kept":null}');
    expect(canonicalJson([undefined, () => 1, 'x'])).toBe(JSON.stringify([undefined, () => 1, 'x']));
    // Exactly as JSON.stringify: symbol members, a toJSON returning undefined,
    // holes, non-finite numbers, and a toJSON called once (never again on its result).
    const self = { a: 1, toJSON() { return this; } };
    // eslint-disable-next-line no-sparse-arrays
    for (const value of [{ a: Symbol('s'), b: 1 }, { a: { toJSON: () => undefined }, b: 1 }, [, 1], [Symbol('s')], { a: Number.NaN, b: Infinity }, self]) {
      expect(canonicalJson(value)).toBe(JSON.stringify(value));
    }
    // A cycle or a BigInt is refused by name, never a stack overflow.
    const cyclic: Record<string, unknown> = {}; cyclic['self'] = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/^canonicalJson: a circular structure has no JSON form$/u);
    expect(() => canonicalJson({ n: 1n })).toThrow(/^canonicalJson: a BigInt has no JSON form$/u);
    // toJSON receives its key, and boxed primitives unwrap, as JSON.stringify does.
    const keyed = { a: { toJSON: (key: string) => `key ${key}` }, list: [{ toJSON: (key: string) => `index ${key}` }] };
    expect(canonicalJson(keyed)).toBe(JSON.stringify(keyed));
    const boxed = { b: new Boolean(false), n: new Number(1), s: new String('x') };
    expect(canonicalJson(boxed)).toBe(JSON.stringify(boxed));
    expect(() => canonicalJson({ n: Object(1n) })).toThrow(/^canonicalJson: a BigInt has no JSON form$/u);
    // Deep nesting is refused by name, never a stack overflow; ordinary depth is fine.
    const nest = (depth: number): unknown => { let value: unknown = 1; for (let level = 0; level < depth; level += 1) value = { v: value }; return value; };
    expect(canonicalJson(nest(200))).toBe(JSON.stringify(nest(200)));
    expect(() => canonicalJson(nest(10_000))).toThrow(/^canonicalJson: nesting deeper than 256 has no canonical form$/u);
    expect(canonicalJson(nest(256))).toBe(JSON.stringify(nest(256)));
    expect(() => canonicalJson(nest(257))).toThrow(/nesting deeper than 256/u);
    // Boxed values unwrap through ToString/ToNumber; a spoofed BigInt tag is an ordinary object.
    const overridden = { s: Object.assign(new String('x'), { toString: () => 'y' }), t: { [Symbol.toStringTag]: 'BigInt', a: 1 } };
    expect(canonicalJson(overridden)).toBe(JSON.stringify(overridden));
    // A throwing getter, and a huge (sparse) array, are refused by name.
    expect(() => canonicalJson({ get a(): unknown { throw new Error('no'); } })).toThrow(/^canonicalJson: the value at "a" cannot be read$/u);
    expect(() => canonicalJson([1, { toJSON() { throw new Error('no'); } }])).toThrow(/^canonicalJson: the value at "1" cannot be read$/u);
    expect(() => canonicalJson(new Array(100_001))).toThrow(/^canonicalJson: an array of 100001 items has no canonical form$/u);
    expect(() => canonicalJson(new Array(100_000))).not.toThrow();
    // Shared sub-arrays count every time they are walked: the whole walk is bounded.
    const leaf = new Array<number>(1000).fill(0);
    expect(() => canonicalJson(new Array<number[]>(1000).fill(leaf))).toThrow(/^canonicalJson: more than 1000000 values have no canonical form$/u);
    // A hostile array or object is refused by name, wherever its read throws.
    const throwingIndex = new Proxy([1], { get: (target, key) => { if (key === '0') throw new Error('no'); return Reflect.get(target, key) as unknown; } });
    expect(() => canonicalJson({ list: throwingIndex })).toThrow(/^canonicalJson: the value at "0" cannot be read$/u);
    const throwingKeys = new Proxy({}, { ownKeys: () => { throw new Error('no'); } });
    expect(() => canonicalJson({ bag: throwingKeys })).toThrow(/^canonicalJson: the value at "bag" cannot be read$/u);
    const throwingLength = new Proxy([1], { get: (target, key) => { if (key === 'length') throw new Error('no'); return Reflect.get(target, key) as unknown; } });
    expect(() => canonicalJson({ list: throwingLength })).toThrow(/^canonicalJson: the value at "list" cannot be read$/u);
    const oddLength = new Proxy([1], { get: (target, key) => (key === 'length' ? { valueOf: () => { throw new Error('no'); } } : Reflect.get(target, key) as unknown) });
    expect(() => canonicalJson({ list: oddLength })).toThrow(/^canonicalJson: the value at "list" cannot be read$/u);
    for (const length of [Number.NaN, -1, 1.5, 2 ** 53]) {
      const counted = new Proxy([1], { get: (target, key) => (key === 'length' ? length : Reflect.get(target, key) as unknown) });
      expect(() => canonicalJson({ list: counted }), String(length)).toThrow(/^canonicalJson: the value at "list" cannot be read$/u);
    }
    const revocable = Proxy.revocable([1], {});
    revocable.revoke();
    expect(() => canonicalJson({ gone: revocable.proxy })).toThrow(/^canonicalJson: the value at "gone" cannot be read$/u);
    // ...and so is one that revokes itself on its last prototype read, just before the array check.
    let prototypeReads = 0;
    const lateRevoked = Proxy.revocable([1], { getPrototypeOf: (target) => { if ((prototypeReads += 1) === 3) lateRevoked.revoke(); return Reflect.getPrototypeOf(target); } });
    expect(() => canonicalJson({ late: lateRevoked.proxy })).toThrow(/^canonicalJson: the value at "late" cannot be read$/u);
    expect(prototypeReads).toBe(3);
    // A boxed boolean serializes by its value, whatever its own valueOf says.
    const spoofed = { b: Object.assign(new Boolean(false), { valueOf: () => true }) };
    expect(canonicalJson(spoofed)).toBe('{"b":false}');
    expect(canonicalJson(spoofed)).toBe(JSON.stringify(spoofed));
    // A repeated (non-circular) member is no cycle.
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('a decision recorded before fingerprints existed is the same decision on upgrade (#369)', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const ops = fakeOps();
    const pass = () => runSilasAutopilot({ digest: digest({ releaseEligible: [releaseRow()] }), config: enabled(), ledger: ledger.port, ops: ops.ops });
    await pass();
    const [first] = ledger.decisions();
    const { fingerprint: _fingerprint, ...legacy } = first!.payload as Record<string, unknown>;
    // Rewrite history as a pre-#369 deployment left it: no fingerprint, and
    // its would-call object read back with its keys in another order.
    const reversed = (value: unknown): unknown => value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse().map(([key, member]) => [key, reversed(member)])) : value;
    (first as { payload: unknown }).payload = { ...legacy, would_call: reversed(legacy['would_call']) };
    expect(JSON.stringify((first!.payload as { would_call?: unknown }).would_call)).not.toBe(JSON.stringify(legacy['would_call']));
    await pass();
    expect(ledger.decisions()).toHaveLength(1);
  });

  it('enforce performs exactly one call per decision, and reports the failure of one', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(result.enforced).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('releaseLane');
    expect(calls[0]?.input).toEqual({
      jobId: 'job-release',
      ruleId: 'sweep-ack',
      hold: { signal: 'sweep-ack', basis: 'status:done' },
    });
    expect(ledger.decisions()[0]?.payload).toMatchObject({ mode: 'enforce' });

    const failing = fakeOps({
      releaseLane: async () => {
        throw new Error('lane paused');
      },
    });
    const failingLedger = new FakeLedger().job('job-release', 'done');
    const failed = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: failingLedger.port,
      ops: failing.ops,
    });
    // A failed call is not a receipt: the row stays for LLM Silas and the
    // pass reports the failure honestly.
    expect(failed.decisions).toBe(1);
    expect(failed.enforced).toBe(0);
    expect(failed.failures).toBe(1);
  });

  it('every enforce call carries the family as its rule id', async () => {
    const ledger = new FakeLedger()
      .job('job-release', 'done')
      .job('job-verdict', 'in-review')
      .job('job-verify', 'working');
    const { ops, calls } = fakeOps();
    await runSilasAutopilot({
      digest: digest({
        releaseEligible: [releaseRow()],
        verdictsAwaitingDirective: [verdictRow()],
        verificationFailures: [verificationRow()],
      }),
      config: enabled({ 'sweep-ack': 'enforce', 'verdict-rung-directive': 'enforce', 'verification-repair': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(calls.map((call) => [call.method, call.input['ruleId']])).toEqual([
      ['sendDirective', 'verdict-rung-directive'],
      ['sendDirective', 'verification-repair'],
      ['releaseLane', 'sweep-ack'],
    ]);
  });
});

// ------------------------------------------------------------------
// Family: verdict-rung-directive
// ------------------------------------------------------------------

describe('verdict-rung-directive (rule hit and rule miss)', () => {
  it('templates ONE directive per structured blocker and names the round', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        verdictsAwaitingDirective: [
          verdictRow({
            recurringBlockers: [
              blocker({ title: 'Blocker one', location: 'src/a.ts:1', recommendedFix: 'Do the first thing' }),
              blocker({
                title: 'Blocker two',
                location: 'src/b.ts:9',
                recommendedFix: 'Do the second thing',
                fingerprint: 'correctness::src/b.ts::blocker two',
              }),
            ],
          }),
        ],
      }),
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.method).toBe('sendDirective');
    expect(call?.input['ruleId']).toBe('verdict-rung-directive');
    expect(call?.input['sourceRoundId']).toBe('round-1');
    expect(call?.input['jobId']).toBe('job-verdict');
    const directive = String(call?.input['directive']);
    expect(directive).toContain('- Blocker one (src/a.ts:1)');
    expect(directive).toContain('Recommended fix: Do the first thing');
    expect(directive).toContain('- Blocker two (src/b.ts:9)');
    expect(directive).toContain('Recommended fix: Do the second thing');
  });

  it('refuses (leaving the row for LLM Silas) when a blocker has no recommended fix', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        verdictsAwaitingDirective: [verdictRow({ recurringBlockers: [blocker({ recommendedFix: undefined })] })],
      }),
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
    expect(ledger.decisions()).toEqual([]);
  });

  it('refuses a blocker with no location, and a row with no blocker at all', async () => {
    for (const row of [
      verdictRow({ recurringBlockers: [blocker({ location: '  ' })] }),
      verdictRow({ recurringBlockers: [], blockerCount: 0 }),
    ]) {
      const ledger = new FakeLedger().job('job-verdict', 'in-review');
      const { ops, calls } = fakeOps();
      const result = await runSilasAutopilot({
        digest: digest({ verdictsAwaitingDirective: [row] }),
        config: enabled({ 'verdict-rung-directive': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(result.refusals).toBe(1);
      expect(calls).toEqual([]);
    }
  });

  it('refuses when the blockers do not uniformly name the directive rung', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        verdictsAwaitingDirective: [
          verdictRow({
            recurringBlockers: [
              blocker(),
              blocker({ advice: 'rebrief', fingerprint: 'correctness::src/c.ts::third' }),
            ],
          }),
        ],
      }),
      config: enabled({ 'verdict-rung-directive': 'enforce', 'verdict-rung-rebrief': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
    expect(result.refusals).toBe(1);
  });
});

// ------------------------------------------------------------------
// Family: verdict-rung-rebrief
// ------------------------------------------------------------------

describe('verdict-rung-rebrief (rule hit and rule miss)', () => {
  it('fires when every blocker names the rebrief rung, and templates the note', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        verdictsAwaitingDirective: [verdictRow({ recurringBlockers: [blocker({ advice: 'rebrief', consecutiveRounds: 3 })] })],
      }),
      config: enabled({ 'verdict-rung-rebrief': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('sendRebrief');
    expect(calls[0]?.input['ruleId']).toBe('verdict-rung-rebrief');
    expect(calls[0]?.input['sourceRoundId']).toBe('round-1');
    expect(String(calls[0]?.input['note'])).toContain('- The gate is skipped on retry');
  });

  it('does not fire for the directive rung (rule miss) — the other family owns the row', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ verdictsAwaitingDirective: [verdictRow()] }),
      config: enabled({ 'verdict-rung-rebrief': 'enforce', 'verdict-rung-directive': 'off' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(0);
    expect(calls).toEqual([]);
    expect(ledger.decisions()).toEqual([]);
  });

  it('leaves the row when the escalation rung is the row advice', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        verdictsAwaitingDirective: [verdictRow({ recurringBlockers: [blocker({ advice: 'escalate', consecutiveRounds: 4 })] })],
      }),
      config: enabled({
        'verdict-rung-directive': 'enforce',
        'verdict-rung-rebrief': 'enforce',
      }),
      ledger: ledger.port,
      ops,
    });
    // verdict-rung-escalate is deliberately not an autopilot family.
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
    expect(result.refusals).toBe(1);
  });
});

// ------------------------------------------------------------------
// Family: verification-repair
// ------------------------------------------------------------------

describe('verification-repair (rule hit and rule miss)', () => {
  it('carries the exact verification-failure fingerprint', async () => {
    const ledger = new FakeLedger().job('job-verify', 'working');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ verificationFailures: [verificationRow()] }),
      config: enabled({ 'verification-repair': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.input).toMatchObject({
      jobId: 'job-verify',
      ruleId: 'verification-repair',
      blockerFingerprint: 'verification-failure:unit@run-9',
    });
    expect(String(calls[0]?.input['directive'])).toContain('unit verification run FAILED');
  });

  it('refuses a null scope and a null run id (the #117 deferral)', async () => {
    for (const row of [verificationRow({ scope: null }), verificationRow({ runId: null })]) {
      const ledger = new FakeLedger().job('job-verify', 'working');
      const { ops, calls } = fakeOps();
      const result = await runSilasAutopilot({
        digest: digest({ verificationFailures: [row] }),
        config: enabled({ 'verification-repair': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(result.refusals).toBe(1);
      expect(calls).toEqual([]);
    }
  });

  it('refuses while a verification is already in flight on the lane', async () => {
    const ledger = new FakeLedger().job('job-verify', 'working');
    ledger.state.unsettledVerificationJobs.push('job-verify');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ verificationFailures: [verificationRow()] }),
      config: enabled({ 'verification-repair': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Family: pr-conflict-rebase
// ------------------------------------------------------------------

describe('pr-conflict-rebase (rule hit and rule miss)', () => {
  it('sends ONE conflict-integration directive with pr-conflict:<head>', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'working');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.input).toMatchObject({
      jobId: 'job-conflict',
      ruleId: 'pr-conflict-rebase',
      blockerFingerprint: `pr-conflict:${'b'.repeat(40)}`,
    });
    expect(String(calls[0]?.input['directive'])).toContain('Merge the PR base into your task branch');
  });

  it('refuses when the head sha is unknown (no fingerprint to land)', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'working');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow({ headSha: null })] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('counts UNSENT durable failures for this head (issue #243 R2-H6)', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'working');
    const fingerprint = `pr-conflict:${'b'.repeat(40)}`;
    // Two durable FAILED requests with this head fingerprint — and NOT one
    // `silas.directive-sent` receipt between them (a refused supersession or
    // positive no-delivery records `silas.directive-failed` alone). The old
    // sent-receipt-only count left this counter at zero and re-fired.
    for (const requestId of ['req-1', 'req-2']) {
      ledger.state.failedDirectives.push({
        jobId: 'job-conflict',
        requestId,
        payload: JSON.stringify({ directive: 'x', blocker_fingerprint: fingerprint }),
      });
    }
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);

    // One failure still allows the second attempt.
    ledger.state.failedDirectives.pop();
    const retry = fakeOps();
    const second = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops: retry.ops,
    });
    expect(second.decisions).toBe(1);

    // A failure for a DIFFERENT head never counts against this one.
    ledger.state.failedDirectives.push({
      jobId: 'job-conflict',
      requestId: 'req-other',
      payload: JSON.stringify({ directive: 'x', blocker_fingerprint: `pr-conflict:${'c'.repeat(40)}` }),
    });
    const third = fakeOps();
    const otherHead = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops: third.ops,
    });
    expect(otherHead.decisions).toBe(1);

    // An owner abandonment for this head is an unknown outcome, never a
    // spent attempt: one alone, with no failure beside it, stops the
    // automatic retry.
    ledger.state.failedDirectives = ledger.state.failedDirectives.filter((record) => record.requestId !== 'req-1');
    ledger.state.failedDirectives.push({ jobId: 'job-conflict', requestId: 'req-abandoned',
      payload: JSON.stringify({ directive: 'x', blocker_fingerprint: fingerprint }), abandonedAt: '2026-10-24T00:00:00.000Z' });
    const fourth = fakeOps();
    const abandoned = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops: fourth.ops,
    });
    expect(abandoned.decisions).toBe(0);
    expect(abandoned.refusals).toBe(1);
    expect(fourth.calls).toEqual([]);

    // GitLab's same-SHA abandonment belongs to an exact MR and episode.
    // A foreign or legacy ambiguous request cannot suppress this episode;
    // an abandonment bound to it remains an unknown-outcome stop.
    const mr = 'https://gitlab.example.test/acme/widget/-/merge_requests/7';
    const row = conflictRow({ prUrl: mr, gitlabEpisodeStartSeq: 123 });
    ledger.state.failedDirectives = [
      { jobId: 'job-conflict', requestId: 'foreign-abandon', abandonedAt: '2026-10-24T00:00:00.000Z',
        payload: JSON.stringify({ blocker_fingerprint: fingerprint, gitlab_conflict: { prUrl: mr.replace('/7', '/8'), episodeStartSeq: 120 } }) },
      { jobId: 'job-conflict', requestId: 'legacy-abandon', abandonedAt: '2026-10-24T00:00:00.000Z',
        payload: JSON.stringify({ blocker_fingerprint: fingerprint }) },
      { jobId: 'job-conflict', requestId: 'old-episode-abandon', abandonedAt: '2026-10-24T00:00:00.000Z',
        payload: JSON.stringify({ blocker_fingerprint: fingerprint, gitlab_conflict: { prUrl: mr, episodeStartSeq: 121 } }) },
    ];
    const foreign = fakeOps();
    const eligible = await runSilasAutopilot({ digest: digest({ conflictingPrs: [row] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }), ledger: ledger.port, ops: foreign.ops });
    expect(eligible.decisions).toBe(1); expect(foreign.calls).toHaveLength(1);
    ledger.state.failedDirectives.push({ jobId: 'job-conflict', requestId: 'same-episode-abandon', abandonedAt: '2026-10-24T00:00:00.000Z',
      payload: JSON.stringify({ blocker_fingerprint: fingerprint, gitlab_conflict: { prUrl: mr, episodeStartSeq: 123 } }) });
    const matched = fakeOps();
    const refused = await runSilasAutopilot({ digest: digest({ conflictingPrs: [row] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }), ledger: ledger.port, ops: matched.ops });
    expect(refused.refusals).toBe(1); expect(matched.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Family: clean-abort-service-restart
// ------------------------------------------------------------------

describe('clean-abort-service-restart (rule hit and rule miss)', () => {
  it('re-arms the proved head of the clean abort', async () => {
    const sha = 'c'.repeat(40);
    const ledger = new FakeLedger().job('job-abort', 'in-review').round('round-abort', 'job-abort', sha);
    ledger.record('job-abort', 'job.delivered', { sha });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        prWithoutReview: [prWithoutReviewRow({ jobId: 'job-abort', cleanAbort: { roundId: 'round-abort', ruleId: 'clean-abort-service-restart' } })],
      }),
      config: enabled({ 'clean-abort-service-restart': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('triggerReview');
    expect(calls[0]?.input).toEqual({
      jobId: 'job-abort',
      ruleId: 'clean-abort-service-restart',
      sourceRoundId: 'round-abort',
      hold: { signal: 'clean-abort-service-restart', basis: 'round:round-abort' },
    });
  });

  it('refuses when the delivered head moved since the aborted round (stale re-arm)', async () => {
    const ledger = new FakeLedger().job('job-abort', 'in-review').round('round-abort', 'job-abort', 'c'.repeat(40));
    ledger.record('job-abort', 'job.delivered', { sha: 'd'.repeat(40) });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        prWithoutReview: [prWithoutReviewRow({ jobId: 'job-abort', cleanAbort: { roundId: 'round-abort', ruleId: 'clean-abort-service-restart' } })],
      }),
      config: enabled({ 'clean-abort-service-restart': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses when the round is not this job’s, or the job is not review-eligible', async () => {
    const foreign = new FakeLedger().job('job-abort', 'in-review').round('round-abort', 'other-job', 'c'.repeat(40));
    foreign.record('job-abort', 'job.delivered', { sha: 'c'.repeat(40) });
    const terminal = new FakeLedger().job('job-abort', 'blocked');
    for (const ledger of [foreign, terminal]) {
      const { ops, calls } = fakeOps();
      const result = await runSilasAutopilot({
        digest: digest({
          prWithoutReview: [prWithoutReviewRow({ jobId: 'job-abort', cleanAbort: { roundId: 'round-abort', ruleId: 'clean-abort-service-restart' } })],
        }),
        config: enabled({ 'clean-abort-service-restart': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(result.refusals).toBe(1);
      expect(calls).toEqual([]);
    }
  });
});

// ------------------------------------------------------------------
// Family: pr-review-trigger
// ------------------------------------------------------------------

describe('pr-review-trigger (rule hit and rule miss)', () => {
  it('arms the review only when ci-green sits on the delivered head', async () => {
    const sha = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha });
    ledger.record('job-review', 'github.ci-green', { sha, repo: 'mssoka/gru-command' });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ prWithoutReview: [prWithoutReviewRow()] }),
      config: enabled({ 'pr-review-trigger': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('triggerReview');
    // Issue #243 H4: the arm binds the sha the green proved, so the awaited
    // review setup cannot re-resolve a newer live PR head.
    expect(calls[0]?.input).toEqual({
      jobId: 'job-review',
      ruleId: 'pr-review-trigger',
      targetRef: sha,
      boundDeliveredSha: sha,
      hold: { signal: 'pr-review-trigger', basis: 'pr-review:none' },
    });
  });

  it('refuses when the green belongs to an older head', async () => {
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: 'e'.repeat(40) });
    ledger.record('job-review', 'github.ci-green', { sha: 'f'.repeat(40) });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ prWithoutReview: [prWithoutReviewRow()] }),
      config: enabled({ 'pr-review-trigger': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses when there is no ci-green observation at all', async () => {
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: 'e'.repeat(40) });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ prWithoutReview: [prWithoutReviewRow()] }),
      config: enabled({ 'pr-review-trigger': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });

  it('never claims a clean-abort row (the re-arm rule owns it)', async () => {
    const ledger = new FakeLedger().job('job-review', 'in-review');
    ledger.record('job-review', 'job.delivered', { sha: 'e'.repeat(40) });
    ledger.record('job-review', 'github.ci-green', { sha: 'e'.repeat(40) });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({
        prWithoutReview: [
          prWithoutReviewRow({ cleanAbort: { roundId: 'round-abort', ruleId: 'clean-abort-service-restart' } }),
        ],
      }),
      // Only pr-review-trigger is enabled: the clean-abort row must not be
      // claimed by it, and the disabled family records nothing.
      config: enabled({ 'pr-review-trigger': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Family: sweep-ack
// ------------------------------------------------------------------

describe('sweep-ack (rule hit and rule miss)', () => {
  it('releases a terminal job’s lane', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('releaseLane');
    expect(calls[0]?.input).toEqual({
      jobId: 'job-release',
      ruleId: 'sweep-ack',
      hold: { signal: 'sweep-ack', basis: 'status:done' },
    });
  });

  it('refuses a lane whose job is not terminal any more', async () => {
    const ledger = new FakeLedger().job('job-release', 'working');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow({ status: 'merged' })] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Family: delivered-pr-register
// ------------------------------------------------------------------

describe('delivered-pr-register (rule hit and rule miss)', () => {
  it('registers the exactly-one open PR for the delivered branch', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'delivered');
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => ({ kind: 'found', pulls: [{ number: 12, url: 'https://github.com/mssoka/gru-command/pull/12' }] }),
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('listOpenPrsForHead');
    expect(calls[0]?.input).toEqual({ repoPath: '/tmp/lane/job-delivered', branch: 'gru/job-delivered' });
    expect(calls[1]?.method).toBe('registerPr');
    expect(calls[1]?.input).toEqual({
      jobId: 'job-delivered',
      url: 'https://github.com/mssoka/gru-command/pull/12',
      ruleId: 'delivered-pr-register',
      hold: { signal: 'delivered-pr-register', basis: 'delivered:none' },
      deliveredSeq: null,
    });
  });

  it('refuses zero and several PRs (a real exception — Silas decides)', async () => {
    for (const pulls of [
      [],
      [
        { number: 1, url: 'https://github.com/mssoka/gru-command/pull/1' },
        { number: 2, url: 'https://github.com/mssoka/gru-command/pull/2' },
      ],
    ]) {
      const ledger = new FakeLedger().job('job-delivered', 'delivered');
      const { ops, calls } = fakeOps({ listOpenPrsForHead: async () => ({ kind: 'found', pulls }) });
      const result = await runSilasAutopilot({
        digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
        config: enabled({ 'delivered-pr-register': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(result.refusals).toBe(1);
      expect(calls.map((call) => call.method)).toEqual(['listOpenPrsForHead']);
    }
  });

  it('refuses a row with no branch or no lane path (nothing to ask GitHub about)', async () => {
    for (const row of [deliveredRow({ branch: null }), deliveredRow({ lanePath: null })]) {
      const ledger = new FakeLedger().job('job-delivered', 'delivered');
      const { ops, calls } = fakeOps();
      const result = await runSilasAutopilot({
        digest: digest({ deliveredWithoutPr: [row] }),
        config: enabled({ 'delivered-pr-register': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(calls).toEqual([]);
    }
  });

  it('refuses once the job already carries a PR', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'in-review', 'https://github.com/mssoka/gru-command/pull/3');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe('delivered branch discovery: production row boundary', () => {
  const expectOriginRefused = async (kind: 'unsupported' | 'unresolved', origin: RepoRef | null): Promise<void> => {
    const ledger = new FakeLedger().job('job-delivered');
    const gh = vi.fn(async () => []);
    const gitlab = vi.fn(async () => ({ kind: 'found' as const, pulls: [] }));
    const logs: Record<string, unknown>[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger: ledger as unknown as LedgerApi,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: gh },
      gitlab,
      resolveRemote: () => origin,
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
      log: (_level, _msg, fields) => { if (fields !== undefined) logs.push(fields); },
    });
    expect(result).toMatchObject({ ok: true, refusals: 1, failures: 0 });
    expect(String(logs[0]?.['reason'])).toMatch(kind === 'unsupported' ? /unsupported provider/u : /no resolvable origin/u);
    expect(gh).not.toHaveBeenCalled();
    expect(gitlab).not.toHaveBeenCalled();
  };

  it('refuses an unsupported origin without asking either provider', async () => {
    await expectOriginRefused('unsupported', { host: 'code.example.test', owner: 'group', repo: 'app' });
  });

  it('refuses an unresolved origin without asking either provider', async () => {
    await expectOriginRefused('unresolved', null);
  });

  it('contains one failed provider lookup and still registers a later row', async () => {
    const ledger = new FakeLedger().job('job-first').job('job-later');
    const rows = [
      deliveredRow({ jobId: 'job-first', branch: 'gru/first' }),
      deliveredRow({ jobId: 'job-later', branch: 'gru/later' }),
    ];
    let firstFails = true;
    const marker = 'synthetic-credential-marker-1a2b3c';
    const logs: unknown[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger: ledger as unknown as LedgerApi,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: (jobId, url) => { ledger.state.jobs.get(jobId)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: async ({ head }) => {
        if (head === 'gru/first' && firstFails) throw new Error(`${marker}${'x'.repeat(20_000)}`);
        return [{ number: 7, headRef: head, headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' }];
      } },
      resolveRemote: () => ({ host: 'github.com', owner: 'group', repo: 'app' }),
    });
    const pass = () => runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: rows }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });
    const result = await pass();
    expect(result.ok).toBe(false);
    expect(result.failures).toBe(1);
    expect(result.lookupFailures).toEqual([{ rule: 'delivered-pr-register', job: 'job-first', provider: 'github', reason: 'read-failed' }]);
    expect(ledger.state.jobs.get('job-first')?.prUrl).toBeNull();
    expect(ledger.state.jobs.get('job-later')?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent('job-first', 'silas.pr-registered')).toBeNull();
    expect(ledger.latestJobEvent('job-later', 'silas.pr-registered')).not.toBeNull();
    expect(JSON.stringify({ logs, events: ledger.state.events, result })).not.toContain(marker);
    expect(JSON.stringify(result.lookupFailures).length).toBeLessThan(300);

    firstFails = false;
    const retry = await pass();
    expect(retry.ok).toBe(true);
    expect(ledger.state.jobs.get('job-first')?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent('job-first', 'silas.pr-registered')).not.toBeNull();
  });
});

// The actual GitLab adapter is bound through the production ops and row
// planner. Only the glab CLI run is synthetic (a fake runner, or a fake glab
// executable for the production runner).
const GITLAB_ORIGIN: RepoRef = { host: 'gitlab.corp.example', owner: 'group/subgroup', repo: 'app' };
const GITLAB_PROJECT = 'group/subgroup/app';
const GITLAB_BRANCH = 'feature/fix/slash';
const GITLAB_URL = `https://${GITLAB_ORIGIN.host}/${GITLAB_PROJECT}/-/merge_requests/17`;

function gitlabMr(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iid: 17,
    state: 'opened',
    source_branch: GITLAB_BRANCH,
    source_project_id: 701,
    target_project_id: 701,
    web_url: GITLAB_URL,
    ...overrides,
  };
}

interface GitLabPageFixture {
  readonly body: unknown;
  /** null means the provider omitted the exhaustion header. */
  readonly next?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly status?: number;
  readonly throws?: boolean;
}

/** What `glab api --include` prints: the status line, headers, a blank line
 * and the body. glab exits nonzero on an HTTP error, after printing it. */
function glabOutput(status: number, headers: Readonly<Record<string, string>>, body: unknown): GhCommandResult {
  const head = [`HTTP/2.0 ${status} ${status < 400 ? 'OK' : 'Error'}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  return { status: status < 400 ? 0 : 1, stdout: `${head.join('\r\n')}\r\n\r\n${JSON.stringify(body)}`, stderr: '' };
}

/** The GitLab API URL one `glab api --hostname <host> --include <path>` run reads. */
function glabUrl(args: readonly string[]): URL {
  if (args.length !== 5 || args[0] !== 'api' || args[1] !== '--hostname' || args[3] !== '--include') {
    throw new Error(`unexpected glab arguments: ${JSON.stringify(args)}`);
  }
  return new URL(`https://${args[2]}/api/v4/${args[4]}`);
}

/** A real executable standing in for glab, for the production runner: it
 * logs its arguments and answers the project read with the origin's
 * metadata and the listing with `listing`. */
function writeFakeGlab(dir: string, listing: 'oversized' | 'invalid-utf8' | 'hang' | readonly unknown[]): {
  readonly path: string;
  readonly calls: () => readonly (readonly string[])[];
} {
  const path = join(dir, 'glab');
  const log = join(dir, 'glab-calls.jsonl');
  writeFileSync(path, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');`,
    "const head = (extra) => 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n' + extra + '\\r\\n';",
    `const listing = ${JSON.stringify(listing)};`,
    "if (listing === 'hang') {",
    '  setInterval(() => {}, 1000);',
    "} else if (!String(args[args.length - 1]).includes('/merge_requests')) {",
    `  process.stdout.write(head('') + ${JSON.stringify(JSON.stringify({ id: 701, path_with_namespace: 'group/subgroup/app' }))});`,
    "} else if (listing === 'oversized') {",
    "  process.stdout.write(head('X-Next-Page: \\r\\n'));",
    '  process.stdout.write(Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));',
    "} else if (listing === 'invalid-utf8') {",
    "  process.stdout.write(head('X-Next-Page: \\r\\n'));",
    '  process.stdout.write(Buffer.from([0xff]));',
    '} else {',
    "  process.stdout.write(head('X-Next-Page: \\r\\n') + JSON.stringify(listing));",
    '}',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])
      : [],
  };
}

function gitlabDiscoveryRig(
  pages: readonly GitLabPageFixture[],
  projectBody: unknown = { id: 701, path_with_namespace: GITLAB_PROJECT },
) {
  const ledger = new FakeLedger().job('job-delivered');
  const gh = vi.fn(async () => []);
  const requests: { readonly url: string; readonly args: readonly string[] }[] = [];
  const glab: GhCommandRunner = async (args) => {
    const url = glabUrl(args);
    requests.push({ url: url.href, args });
    if (!url.pathname.endsWith('/merge_requests')) return glabOutput(200, {}, projectBody);
    const page = Number(url.searchParams.get('page'));
    const fixture = pages[page - 1];
    if (fixture === undefined || fixture.throws === true) return { status: -1, stdout: '', stderr: '', error: 'gh api timed out after 15000 ms' };
    const headers: Record<string, string> = { ...fixture.headers };
    if (fixture.next !== null) headers['X-Next-Page'] = fixture.next ?? '';
    return glabOutput(fixture.status ?? 200, headers, fixture.body);
  };
  const gitlab = vi.fn((input: GitLabDeliveredPrInput) => readGitLabDeliveredPrs(input, { run: glab }));
  const writes: { readonly jobId: string; readonly url: string }[] = [];
  const ops = createSilasAutopilotOps({
    ...nativeSeams,
    ledger: ledger as unknown as LedgerApi,
    wave: waveStub(),
    registry: {} as never,
    worktrees: {} as never,
    dispatch: { recordPr: (jobId, url) => {
      writes.push({ jobId, url });
      ledger.state.jobs.get(jobId)!.prUrl = url;
      return { prUrl: url };
    } },
    gh: { listPullsForHead: gh },
    gitlab,
    resolveRemote: () => GITLAB_ORIGIN,
  });
  const run = (mode: 'off' | 'dry-run' | 'enforce' = 'enforce') => runSilasAutopilot({
    digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
    config: enabled({ 'delivered-pr-register': mode }),
    ledger: ledger.port,
    ops,
  });
  return { ledger, gh, gitlab, requests, writes, run };
}

describe('GitLab delivered-branch discovery through the production binding', () => {
  it('selects only the GitHub port for a GitHub origin through the row planner', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const repo = { host: 'github.com', owner: 'group', repo: 'app' };
    const gh = vi.fn(async ({ head }: { readonly head: string }) => [
      { number: 7, headRef: head, headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' },
      { number: 8, headRef: head, headSha: null, state: 'closed', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/8' },
      { number: 9, headRef: head, headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: null },
    ]);
    const gitlab = vi.fn(async () => ({ kind: 'found' as const, pulls: [] }));
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (jobId, url) => { ledger.state.jobs.get(jobId)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: gh }, gitlab, resolveRemote: () => repo,
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops,
    });
    expect(result).toMatchObject({ ok: true, enforced: 1 });
    expect(gh).toHaveBeenCalledExactlyOnceWith({ repo, head: GITLAB_BRANCH });
    expect(gitlab).not.toHaveBeenCalled();
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')?.payload).toMatchObject({ url: 'https://github.com/group/app/pull/7' });
  });

  it('queries the nested origin and slash branch, maps a unique MR and registers its receipt', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()] }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: true, decisions: 1, enforced: 1, failures: 0 });
    expect(rig.gh).not.toHaveBeenCalled();
    expect(rig.gitlab).toHaveBeenCalledExactlyOnceWith({ repo: GITLAB_ORIGIN, head: GITLAB_BRANCH });
    expect(rig.requests).toHaveLength(2);
    const project = new URL(rig.requests[0]!.url);
    const listing = new URL(rig.requests[1]!.url);
    expect(project.origin).toBe(`https://${GITLAB_ORIGIN.host}`);
    expect(project.pathname).toBe('/api/v4/projects/group%2Fsubgroup%2Fapp');
    expect(listing.pathname).toBe('/api/v4/projects/group%2Fsubgroup%2Fapp/merge_requests');
    expect(listing.searchParams.get('state')).toBe('opened');
    expect(listing.searchParams.get('source_branch')).toBe(GITLAB_BRANCH);
    expect(listing.search).toContain('feature%2Ffix%2Fslash');
    expect(listing.searchParams.get('per_page')).toBe('100');
    expect(listing.searchParams.get('page')).toBe('1');
    // Both reads are the user's own glab login on the origin host: no token
    // is read or passed, and no other host is named.
    expect(rig.requests[0]!.args).toEqual(['api', '--hostname', GITLAB_ORIGIN.host, '--include', 'projects/group%2Fsubgroup%2Fapp']);
    expect(rig.requests[1]!.args.slice(0, 4)).toEqual(['api', '--hostname', GITLAB_ORIGIN.host, '--include']);
    expect(rig.writes).toEqual([{ jobId: 'job-delivered', url: GITLAB_URL }]);
    expect(rig.ledger.latestJobEvent('job-delivered', 'silas.pr-registered')?.payload).toMatchObject({
      url: GITLAB_URL, rule_id: 'delivered-pr-register', source: AUTOPILOT_SOURCE,
    });
  });

  const expectCleanNonmatch = async (body: readonly unknown[]): Promise<void> => {
    const rig = gitlabDiscoveryRig([{ body }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: true, refusals: 1, failures: 0, decisions: 0 });
    expect(rig.writes).toEqual([]);
    expect(rig.ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
    expect(rig.gh).not.toHaveBeenCalled();
  };

  it('does not register an empty result', async () => { await expectCleanNonmatch([]); });
  it('does not register two origin MRs', async () => {
    await expectCleanNonmatch([gitlabMr(), gitlabMr({ iid: 18, web_url: GITLAB_URL.replace('/17', '/18') })]);
  });
  it('does not register a fork source with the correct target URL', async () => {
    await expectCleanNonmatch([gitlabMr({ source_project_id: 702 })]);
  });
  it('does not register a foreign target project', async () => {
    await expectCleanNonmatch([gitlabMr({ target_project_id: 703 })]);
  });
  it('does not register a different host in an otherwise valid URL', async () => {
    await expectCleanNonmatch([gitlabMr({ web_url: 'https://other.example/group/subgroup/app/-/merge_requests/17' })]);
  });
  it('does not register a different project in an otherwise valid URL', async () => {
    await expectCleanNonmatch([gitlabMr({ web_url: 'https://gitlab.corp.example/group/other/app/-/merge_requests/17' })]);
  });
  it('does not register a different valid branch', async () => {
    await expectCleanNonmatch([gitlabMr({ source_branch: 'feature/other' })]);
  });
  it('does not register a closed MR', async () => {
    await expectCleanNonmatch([gitlabMr({ state: 'closed' })]);
  });

  it('registers the origin MR alongside a positively identified fork', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr(), gitlabMr({ iid: 19, source_project_id: 702, web_url: GITLAB_URL.replace('/17', '/19') })] }]);
    expect(await rig.run()).toMatchObject({ ok: true, enforced: 1 });
    expect(rig.writes).toEqual([{ jobId: 'job-delivered', url: GITLAB_URL }]);
  });

  it('does not treat a duplicated MR on two pages as a second proven match or a clean unique result', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()], next: '2' }, { body: [gitlabMr()] }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1, decisions: 0 });
    expect(result.lookupFailures[0]?.reason).toBe('incomplete');
    expect(rig.writes).toEqual([]);
  });

  const expectIncompleteCandidate = async (malformed: Record<string, unknown>): Promise<void> => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr(), gitlabMr({ iid: 19, web_url: GITLAB_URL.replace('/17', '/19'), ...malformed })] }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1, decisions: 0 });
    expect(result.lookupFailures).toEqual([{ rule: 'delivered-pr-register', job: 'job-delivered', provider: 'gitlab', reason: 'incomplete' }]);
    expect(rig.writes).toEqual([]);
    expect(rig.ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  };

  it('fails incomplete alongside a row with a missing source project', async () => { await expectIncompleteCandidate({ source_project_id: null }); });
  it('fails incomplete alongside a row with an unknown state', async () => { await expectIncompleteCandidate({ state: 'unrecognized' }); });
  it('fails incomplete alongside a space-containing branch', async () => { await expectIncompleteCandidate({ source_branch: 'bad branch' }); });
  it('fails incomplete alongside a branch with consecutive dots', async () => { await expectIncompleteCandidate({ source_branch: 'bad..branch' }); });
  it('fails incomplete alongside a branch with an empty component', async () => { await expectIncompleteCandidate({ source_branch: 'bad//branch' }); });
  it('fails incomplete alongside an IID contradicting its URL', async () => { await expectIncompleteCandidate({ iid: 18, web_url: GITLAB_URL.replace('/17', '/19') }); });
  it('fails incomplete alongside an HTTP URL', async () => { await expectIncompleteCandidate({ web_url: GITLAB_URL.replace('https:', 'http:').replace('/17', '/19') }); });
  it('fails incomplete alongside a URL containing credentials', async () => { await expectIncompleteCandidate({ web_url: GITLAB_URL.replace('https://', 'https://user:password@').replace('/17', '/19') }); });
  it('fails incomplete alongside a URL containing a query', async () => { await expectIncompleteCandidate({ web_url: `${GITLAB_URL.replace('/17', '/19')}?token=synthetic` }); });
  it('fails incomplete alongside a URL containing a fragment', async () => { await expectIncompleteCandidate({ web_url: `${GITLAB_URL.replace('/17', '/19')}#fragment` }); });
  it('fails incomplete for an IID mismatch even when it is the only row', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr({ web_url: GITLAB_URL.replace('/17', '/18') })] }]);
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ reason: 'incomplete' }] });
    expect(rig.writes).toEqual([]);
  });

  it('reads the next page and refuses two proven matches instead of registering page one', async () => {
    const rig = gitlabDiscoveryRig([
      { body: [gitlabMr()], next: '2' },
      { body: [gitlabMr({ iid: 18, web_url: GITLAB_URL.replace('/17', '/18') })] },
    ]);
    expect(await rig.run()).toMatchObject({ ok: true, refusals: 1, decisions: 0 });
    expect(rig.requests).toHaveLength(3);
    expect(new URL(rig.requests[2]!.url).searchParams.get('page')).toBe('2');
    expect(rig.writes).toEqual([]);
  });

  it('does not claim uniqueness from mutable offset pages even when exhaustion is reported', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()], next: '2' }, { body: [] }]);
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ reason: 'incomplete' }] });
    expect(rig.requests).toHaveLength(3);
    expect(rig.writes).toEqual([]);
  });

  it('fails closed when a close/reopen shifts an origin match into an already-read offset page', async () => {
    const fork = (iid: number) => gitlabMr({ iid, source_project_id: 800 + iid, web_url: GITLAB_URL.replace('/17', `/${iid}`) });
    const firstPage = [gitlabMr(), ...Array.from({ length: 99 }, (_, index) => fork(1000 + index))];
    // Between pages, a first-page fork closes and an older fork reopens. The
    // second origin MR (IID 18) shifts onto page one, while totals stay 102.
    const secondPage = [fork(2000), fork(2001)];
    const rig = gitlabDiscoveryRig([
      { body: firstPage, next: '2', headers: { 'x-total': '102', 'x-total-pages': '2', 'x-per-page': '100', 'x-page': '1' } },
      { body: secondPage, headers: { 'x-total': '102', 'x-total-pages': '2', 'x-per-page': '100', 'x-page': '2' } },
    ]);
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ reason: 'incomplete' }] });
    expect(rig.writes).toEqual([]);
  });

  const expectLaterPageFailure = async (second: GitLabPageFixture): Promise<void> => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()], next: '2' }, second]);
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1, decisions: 0 });
    expect(rig.requests).toHaveLength(3);
    expect(rig.writes).toEqual([]);
    expect(rig.ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  };

  it('never registers a page-one match when the later read fails', async () => { await expectLaterPageFailure({ body: [], status: 500 }); });
  it('never registers a page-one match when the later page cannot prove exhaustion', async () => { await expectLaterPageFailure({ body: [], next: null }); });
  it('never registers a page-one match when the later page has invalid JSON shape', async () => { await expectLaterPageFailure({ body: { unexpected: true } }); });

  it('never logs or persists the provider error body when a GitLab read fails', async () => {
    const marker = 'synthetic-gitlab-credential-marker';
    const rig = gitlabDiscoveryRig([{ body: { detail: `${marker}${'oversized'.repeat(5000)}` }, status: 500 }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ provider: 'gitlab', reason: 'read-failed' }] });
    expect(JSON.stringify({ result, events: rig.ledger.state.events })).not.toContain(marker);
    expect(rig.writes).toEqual([]);
  });

  const expectInconsistentPagination = async (headers: Readonly<Record<string, string>>): Promise<void> => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()], headers }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1, decisions: 0 });
    expect(result.lookupFailures[0]?.reason).toBe('incomplete');
    expect(rig.writes).toEqual([]);
  };

  it('never claims exhaustion when a Link header advertises another page', async () => {
    await expectInconsistentPagination({ link: '<https://gitlab.corp.example/next>; rel="next"' });
  });
  it('never claims exhaustion when total pages advertise another page', async () => { await expectInconsistentPagination({ 'x-total-pages': '2' }); });
  it('never claims exhaustion when the reported page differs from the request', async () => { await expectInconsistentPagination({ 'x-page': '2' }); });
  it('never claims exhaustion when total count contradicts the returned rows', async () => { await expectInconsistentPagination({ 'x-total': '2', 'x-total-pages': '1' }); });
  it('never claims exhaustion when total count contradicts an empty next page', async () => { await expectInconsistentPagination({ 'x-total': '101', 'x-per-page': '100' }); });
  it('never forgets an earlier page bound', async () => {
    const rig = gitlabDiscoveryRig([
      { body: [gitlabMr()], next: '2', headers: { 'x-total-pages': '3' } },
      { body: [], headers: { 'x-total-pages': '2' } },
    ]);
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ reason: 'incomplete' }] });
    expect(rig.writes).toEqual([]);
  });
  it('does not accept impossible per-page metadata', async () => { await expectInconsistentPagination({ 'x-per-page': '0' }); });

  it('fails closed at the bounded page limit without claiming uniqueness', async () => {
    const pages = Array.from({ length: 10 }, (_, index) => ({ body: index === 0 ? [gitlabMr()] : [], next: String(index + 2) }));
    const rig = gitlabDiscoveryRig(pages);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1 });
    expect(result.lookupFailures[0]?.reason).toBe('incomplete');
    expect(rig.requests).toHaveLength(11);
    expect(rig.writes).toEqual([]);
  });

  const expectGlabAccessFailure = async (answer: GhCommandResult, reason: string): Promise<void> => {
    const ledger = new FakeLedger().job('job-delivered');
    const runs: (readonly string[])[] = [];
    const logs: { readonly level: string; readonly msg: string }[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: () => { throw new Error('must not register'); } },
      gh: { listPullsForHead: async () => { throw new Error('wrong provider'); } },
      gitlab: (input) => readGitLabDeliveredPrs(input, { run: async (args) => { runs.push(args); return answer; } }),
      resolveRemote: () => GITLAB_ORIGIN,
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops,
      log: (level, msg) => { logs.push({ level, msg }); } });
    expect(result).toMatchObject({ ok: false, failures: 1, decisions: 0,
      lookupFailures: [{ rule: 'delivered-pr-register', job: 'job-delivered', provider: 'gitlab', reason }] });
    // The first glab run already names the cause; nothing more is asked.
    expect(runs).toEqual([['api', '--hostname', GITLAB_ORIGIN.host, '--include', 'projects/group%2Fsubgroup%2Fapp']]);
    const loud = logs.filter((entry) => entry.level === 'error');
    expect(loud).toHaveLength(1);
    expect(loud[0]!.msg).toContain(reason);
    expect(loud[0]!.msg).toContain('glab auth login --hostname <origin host>');
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  };
  it('fails loud as glab-missing when glab cannot be run', async () => {
    await expectGlabAccessFailure({ status: -1, stdout: '', stderr: '', error: 'Error: spawn glab ENOENT' }, 'glab-missing');
  });
  it('fails loud as glab-not-logged-in when glab has no login for the origin host', async () => {
    await expectGlabAccessFailure({ status: 1, stdout: '', stderr: 'You are not logged into any GitLab hosts. Run glab auth login to authenticate.' }, 'glab-not-logged-in');
  });
  it('fails loud as glab-login-rejected when GitLab rejects the login', async () => {
    await expectGlabAccessFailure(glabOutput(401, {}, { message: '401 Unauthorized' }), 'glab-login-rejected');
  });
  it('fails loud as glab-missing-scope when the login lacks read_api', async () => {
    await expectGlabAccessFailure(glabOutput(403, {}, { error: 'insufficient_scope', scope: 'read_api api' }), 'glab-missing-scope');
  });
  it('never falls back to a GitLab token in the environment when glab is missing', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    vi.stubEnv('GITLAB_TOKEN', 'synthetic-env-token');
    vi.stubEnv('GL_TOKEN', 'synthetic-env-token');
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await expectGlabAccessFailure({ status: -1, stdout: '', stderr: '', error: 'Error: spawn glab ENOENT' }, 'glab-missing');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  const expectUntrustedHost = async (host: string): Promise<void> => {
    const run = vi.fn<GhCommandRunner>();
    const outcome = await readGitLabDeliveredPrs({ repo: { ...GITLAB_ORIGIN, host }, head: GITLAB_BRANCH }, { run });
    expect(outcome).toEqual({ kind: 'failed', reason: 'read-failed' });
    expect(run).not.toHaveBeenCalled();
  };
  it('never runs glab for a lookalike host', async () => { await expectUntrustedHost('evil.gitlab.attacker.test'); });
  it('never runs glab for host userinfo', async () => { await expectUntrustedHost('gitlab.example.test@attacker.test'); });
  it('never runs glab for a host with query delimiters', async () => { await expectUntrustedHost('gitlab.example.test?redirect=attacker'); });
  it('never runs glab for a host with a port (glab logins are by plain hostname)', async () => { await expectUntrustedHost('gitlab.example.test:8443'); });

  const expectStreamFailureAndLaterSuccess = async (deps: GitLabDeliveredPrDeps, reason: 'read-failed' | 'timeout'): Promise<void> => {
    const ledger = new FakeLedger().job('job-stream').job('job-after-stream');
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: async ({ head }) => [{ number: 7, headRef: head, headSha: null, state: 'open', merged: false,
        mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' }] },
      gitlab: (input) => readGitLabDeliveredPrs(input, deps),
      resolveRemote: (path) => path === '/gitlab' ? GITLAB_ORIGIN : { host: 'github.com', owner: 'group', repo: 'app' },
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [
      deliveredRow({ jobId: 'job-stream', lanePath: '/gitlab', branch: GITLAB_BRANCH }),
      deliveredRow({ jobId: 'job-after-stream', lanePath: '/github', branch: 'later' }),
    ] }), ledger: ledger.port, ops, config: enabled({ 'delivered-pr-register': 'enforce' }) });
    expect(result).toMatchObject({ ok: false, failures: 1, enforced: 1,
      lookupFailures: [{ job: 'job-stream', provider: 'gitlab', reason }] });
    expect(ledger.latestJobEvent('job-stream', 'silas.pr-registered')).toBeNull();
    expect(ledger.state.jobs.get('job-after-stream')?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent('job-after-stream', 'silas.pr-registered')).not.toBeNull();
  };

  const withFakeGlab = async (listing: 'oversized' | 'invalid-utf8' | 'hang', check: (fake: ReturnType<typeof writeFakeGlab>) => Promise<void>): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'gc-fake-glab-'));
    try {
      await check(writeFakeGlab(dir, listing));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('the production glab runner rejects an oversized listing and a later row continues', async () => {
    await withFakeGlab('oversized', async (fake) => {
      await expectStreamFailureAndLaterSuccess({ run: glabDiscoveryRunner(fake.path) }, 'read-failed');
      expect(fake.calls()).toHaveLength(2);
    });
  });

  it('the production glab runner rejects invalid UTF-8 and a later row continues', async () => {
    await withFakeGlab('invalid-utf8', async (fake) => {
      await expectStreamFailureAndLaterSuccess({ run: glabDiscoveryRunner(fake.path) }, 'read-failed');
      expect(fake.calls()).toHaveLength(2);
    });
  });

  it('stops at the whole-lookup deadline and continues the later row', async () => {
    let clock = 0;
    const runs: (readonly string[])[] = [];
    const run: GhCommandRunner = async (args) => {
      runs.push(args);
      clock += 30_000;
      return glabOutput(200, {}, { id: 701, path_with_namespace: GITLAB_PROJECT });
    };
    await expectStreamFailureAndLaterSuccess({ run, now: () => clock }, 'timeout');
    expect(runs).toHaveLength(1);
  });

  it('refuses to use project metadata that cannot bind the origin ID', async () => {
    const rig = gitlabDiscoveryRig([{ body: [gitlabMr()] }], { id: 701, path_with_namespace: 'group/other/app' });
    expect(await rig.run()).toMatchObject({ ok: false, failures: 1 });
    expect(rig.requests).toHaveLength(1);
    expect(rig.writes).toEqual([]);
  });

  it('off makes no lookup; dry-run reads and records the would-register decision only', async () => {
    const off = gitlabDiscoveryRig([{ body: [gitlabMr()] }]);
    expect(await off.run('off')).toMatchObject({ ok: true, decisions: 0 });
    expect(off.gitlab).not.toHaveBeenCalled();
    expect(off.gh).not.toHaveBeenCalled();
    expect(off.requests).toEqual([]);
    const dry = gitlabDiscoveryRig([{ body: [gitlabMr()] }]);
    expect(await dry.run('dry-run')).toMatchObject({ ok: true, decisions: 1, enforced: 0 });
    expect(dry.requests).toHaveLength(2);
    expect(dry.writes).toEqual([]);
    expect(dry.ledger.decisions()[0]?.payload).toMatchObject({
      rule_id: 'delivered-pr-register', mode: 'dry-run', action: 'register-pr', would_call: { url: GITLAB_URL },
    });
    expect(dry.ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  });
});

describe('delivered discovery freshness and provider boundaries', () => {
  it('the planner refuses when a new delivery is recorded during discovery, and registers nothing', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    ledger.record('job-delivered', 'job.delivered', { sha: 'a'.repeat(40) });
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => {
        ledger.record('job-delivered', 'job.delivered', { sha: 'b'.repeat(40) });
        return { kind: 'found', pulls: [{ number: 12, url: 'https://github.com/mssoka/gru-command/pull/12' }] };
      },
    });
    const logs: unknown[][] = [];
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops, log: (...args) => logs.push(args) });
    expect(result).toMatchObject({ decisions: 0, refusals: 1, enforced: 0 });
    expect(calls.map((call) => call.method)).toEqual(['listOpenPrsForHead']);
    expect(JSON.stringify(logs)).toContain('the delivery changed during discovery');
  });

  it('the ops boundary refuses a registration bound to an older delivery and writes nothing', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const origin = { repoPath: '/lane', repo: { host: 'github.com', owner: 'group', repo: 'app' } };
    const writes: string[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { writes.push(url); ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: async () => [] }, resolveRemote: () => origin.repo,
    });
    const discovered = ledger.record('job-delivered', 'job.delivered', { sha: 'a'.repeat(40) }).seq;
    ledger.record('job-delivered', 'job.delivered', { sha: 'b'.repeat(40) });
    const refused = await ops.registerPr({ jobId: 'job-delivered', url: 'https://github.com/group/app/pull/7', ruleId: 'delivered-pr-register',
      origin, deliveredSeq: discovered }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(AutopilotAdmissionRefusedError);
    expect((refused as Error).message).toBe('the delivery changed during PR discovery');
    expect(writes).toEqual([]);
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
    // The same call bound to the current delivery registers: nothing else refused it.
    const current = ledger.latestJobEvent('job-delivered', 'job.delivered')!.seq;
    await ops.registerPr({ jobId: 'job-delivered', url: 'https://github.com/group/app/pull/7', ruleId: 'delivered-pr-register',
      origin, deliveredSeq: current });
    expect(writes).toEqual(['https://github.com/group/app/pull/7']);
  });

  it('normalizes the default HTTPS port for the existing GitHub port without changing its filtering', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const repo = parseRepoRemote('https://github.com:443/group/app.git');
    expect(repo).not.toBeNull();
    const gh = vi.fn(async () => [
      { number: 7, headRef: 'feature/x', headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' },
      { number: 8, headRef: 'feature/x', headSha: null, state: 'closed', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/8' },
    ]);
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: gh }, resolveRemote: () => repo,
    });
    expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: 'feature/x' })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops })).toMatchObject({ ok: true, enforced: 1 });
    expect(gh).toHaveBeenCalledExactlyOnceWith({ repo: { host: 'github.com', owner: 'group', repo: 'app' }, head: 'feature/x' });
    expect(ledger.state.jobs.get('job-delivered')?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).not.toBeNull();
  });

  it('uses the live origin rather than a stale poll cache before running glab', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const oldOrigin = { host: 'gitlab.old.example', owner: 'old', repo: 'app' };
    const liveOrigin = { host: 'gitlab.new.example', owner: 'new', repo: 'app' };
    const url = 'https://gitlab.new.example/new/app/-/merge_requests/17';
    const requestedHosts: string[] = [];
    const run: GhCommandRunner = async (args) => {
      const u = glabUrl(args);
      requestedHosts.push(u.host);
      return u.pathname.endsWith('/merge_requests')
        ? glabOutput(200, { 'X-Next-Page': '' }, [gitlabMr({ web_url: url })])
        : glabOutput(200, {}, { id: 701, path_with_namespace: 'new/app' });
    };
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, link) => { ledger.state.jobs.get(id)!.prUrl = link; return { prUrl: link }; } },
      gh: { listPullsForHead: async () => [] }, resolveRemote: () => oldOrigin, resolveDiscoveryRemote: () => liveOrigin,
      gitlab: (input) => readGitLabDeliveredPrs(input, { run }),
    });
    expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops })).toMatchObject({ ok: true, enforced: 1 });
    expect(requestedHosts).toEqual(['gitlab.new.example', 'gitlab.new.example']);
    expect(ledger.state.jobs.get('job-delivered')?.prUrl).toBe(url);
  });

  it('refuses a result when the origin changes during the awaited read', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    let live: RepoRef = GITLAB_ORIGIN;
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: () => { throw new Error('must not register'); } }, gh: { listPullsForHead: async () => [] },
      resolveRemote: () => GITLAB_ORIGIN, resolveDiscoveryRemote: () => live,
      gitlab: async () => { live = { ...GITLAB_ORIGIN, host: 'gitlab.new.example' }; return { kind: 'found', pulls: [{ number: 17, url: GITLAB_URL }] }; },
    });
    expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops })).toMatchObject({ ok: true, refusals: 1, decisions: 0 });
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  });

  it('rechecks the live origin at the final registration boundary', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    let live: RepoRef = GITLAB_ORIGIN;
    const originalAppend = ledger.appendCustomEvent.bind(ledger);
    ledger.appendCustomEvent = (event) => {
      if (event.kind === AUTOPILOT_DECISION_EVENT) live = { ...GITLAB_ORIGIN, host: 'gitlab.new.example' };
      return originalAppend(event);
    };
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: () => { throw new Error('must not register'); } }, gh: { listPullsForHead: async () => [] },
      resolveRemote: () => GITLAB_ORIGIN, resolveDiscoveryRemote: () => live,
      gitlab: async () => ({ kind: 'found', pulls: [{ number: 17, url: GITLAB_URL }] }),
    });
    expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops })).toMatchObject({ ok: false, failures: 1 });
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  });

  const expectCorrectionDuringLookup = async (kind: 'pendingRevisionJobs' | 'correctiveDebtJobs'): Promise<void> => {
    const ledger = new FakeLedger().job('job-delivered');
    const { ops } = fakeOps({ listOpenPrsForHead: async () => {
      ledger.state[kind].push('job-delivered');
      return { kind: 'found', pulls: [{ number: 17, url: GITLAB_URL }] };
    } });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops });
    expect(result).toMatchObject({ decisions: 0, refusals: 1 });
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  };
  it('rechecks a material amendment arriving during lookup', async () => { await expectCorrectionDuringLookup('pendingRevisionJobs'); });
  it('rechecks corrective verification debt arriving during lookup', async () => { await expectCorrectionDuringLookup('correctiveDebtJobs'); });

  it('rejects a material correction arriving at the final mutation boundary', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const append = ledger.appendCustomEvent.bind(ledger);
    ledger.appendCustomEvent = (event) => {
      if (event.kind === AUTOPILOT_DECISION_EVENT) ledger.state.pendingRevisionJobs.push('job-delivered');
      return append(event);
    };
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: () => { throw new Error('must not register'); } }, gh: { listPullsForHead: async () => [] },
      resolveRemote: () => GITLAB_ORIGIN, gitlab: async () => ({ kind: 'found', pulls: [{ number: 17, url: GITLAB_URL }] }),
    });
    expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ branch: GITLAB_BRANCH })] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops })).toMatchObject({ ok: false, failures: 1 });
    expect(ledger.latestJobEvent('job-delivered', 'silas.pr-registered')).toBeNull();
  });

  it('uses the deployed default GitLab reader (glab on PATH) and the real service to persist the link before its receipt', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-gitlab-durable', repo: 'app', title: 'gitlab', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const dir = mkdtempSync(join(tmpdir(), 'gc-fake-glab-'));
    const fake = writeFakeGlab(dir, [gitlabMr()]);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env['PATH'] ?? ''}`);
    try {
      const service = new DispatchService({ ledger, worktrees: {} as never, spawner: {} as never });
      const ops = createSilasAutopilotOps({
        ...nativeSeams, ledger, wave: waveStub(), registry: {} as never, worktrees: {} as never,
        dispatch: service, gh: { listPullsForHead: async () => { throw new Error('wrong provider'); } },
        resolveRemote: () => GITLAB_ORIGIN,
      });
      expect(await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow({ jobId: job.id, branch: GITLAB_BRANCH })] }),
        config: enabled({ 'delivered-pr-register': 'enforce' }), ledger, ops })).toMatchObject({ ok: true, enforced: 1 });
      expect(fake.calls()).toHaveLength(2);
      expect(fake.calls()[0]).toEqual(['api', '--hostname', GITLAB_ORIGIN.host, '--include', 'projects/group%2Fsubgroup%2Fapp']);
      expect(ledger.getJob(job.id)).toMatchObject({ prUrl: GITLAB_URL, status: 'in-review' });
      const link = ledger.latestJobEvent(job.id, 'job.pr-linked');
      const receipt = ledger.latestJobEvent(job.id, 'silas.pr-registered');
      expect(link?.payload).toMatchObject({ url: GITLAB_URL });
      expect(receipt?.payload).toMatchObject({ url: GITLAB_URL, rule_id: 'delivered-pr-register', source: AUTOPILOT_SOURCE });
      expect(receipt!.seq).toBeGreaterThan(link!.seq);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('delivered lookup failures preserve pass accounting', () => {
  it('counts a failure at the 20th row so a 21st cannot spend another read', async () => {
    const ledger = new FakeLedger();
    const rows = Array.from({ length: 21 }, (_, index) => deliveredRow({ jobId: `job-budget-${index}`, branch: `branch/${index}` }));
    rows.forEach((row) => ledger.job(row.jobId));
    const gh = vi.fn(async ({ head }: { readonly head: string }) => {
      if (head === 'branch/19') throw new Error('synthetic failed read');
      return [];
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: gh },
      resolveRemote: () => ({ host: 'github.com', owner: 'group', repo: 'app' }),
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: rows }), config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops });
    expect(result).toMatchObject({ ok: false, refusals: 19, failures: 1 });
    expect(gh).toHaveBeenCalledTimes(20);
    expect(gh.mock.calls.map(([input]) => input.head)).not.toContain('branch/20');
  });

  it('rotates past 20 persistent failed rows so a healthy 21st row runs on the next pass', async () => {
    const ledger = new FakeLedger();
    const rows = Array.from({ length: 21 }, (_, index) => deliveredRow({ jobId: `job-fair-${index}`,
      branch: `branch/${index}`, lanePath: index === 20 ? '/github' : '/gitlab' }));
    rows.forEach((row) => ledger.job(row.jobId));
    // A reason that fails only its own row, so every row spends a read.
    const gitlab = vi.fn(async () => ({ kind: 'failed' as const, reason: 'incomplete' as const }));
    const gh = vi.fn(async () => [{ number: 7, headRef: 'branch/20', headSha: null, state: 'open', merged: false,
      mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' }]);
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: gh }, gitlab,
      resolveRemote: (path) => path === '/github' ? { host: 'github.com', owner: 'group', repo: 'app' } : GITLAB_ORIGIN,
    });
    const hook = createSilasAutopilotHook({ ledger: ledger.port, ops, config: enabled({ 'delivered-pr-register': 'enforce' }),
      digest: async () => digest({ deliveredWithoutPr: rows }) });
    expect(await hook({ trigger: 'sweep', wakeInFlight: false })).toMatchObject({ ok: false });
    expect(gitlab).toHaveBeenCalledTimes(20);
    expect(gh).not.toHaveBeenCalled();
    expect(await hook({ trigger: 'sweep', wakeInFlight: false })).toMatchObject({ ok: false });
    expect(gh).toHaveBeenCalledTimes(1);
    expect(gitlab).toHaveBeenCalledTimes(39);
    expect(ledger.state.jobs.get('job-fair-20')?.prUrl).toBe('https://github.com/group/app/pull/7');
  });

  it('classifies GitHub throttling and defers that host while continuing a different host', async () => {
    const ledger = new FakeLedger().job('job-throttle').job('job-same').job('job-other');
    const rows = [deliveredRow({ jobId: 'job-throttle', lanePath: '/same', branch: 'first' }),
      deliveredRow({ jobId: 'job-same', lanePath: '/same', branch: 'second' }),
      deliveredRow({ jobId: 'job-other', lanePath: '/other', branch: 'third' })];
    const gh = vi.fn(async ({ repo, head }: { repo: RepoRef; head: string }) => {
      if (repo.host === 'github.com') throw new GhRateLimitedError('synthetic marker never recorded');
      return [{ number: 7, headRef: head, headSha: null, state: 'open', merged: false,
        mergeableState: null, mergeCommitSha: null, url: 'https://other.github/group/app/pull/7' }];
    });
    const logs: unknown[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: gh }, resolveRemote: (path) => ({ host: path === '/same' ? 'github.com' : 'other.github', owner: 'group', repo: 'app' }),
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: rows }), ledger: ledger.port, ops,
      config: enabled({ 'delivered-pr-register': 'enforce' }), log: (...args) => logs.push(args) });
    expect(result).toMatchObject({ ok: false, failures: 1, refusals: 1, enforced: 1,
      lookupFailures: [{ job: 'job-throttle', provider: 'github', reason: 'rate-limit' }] });
    expect(gh.mock.calls.map(([input]) => input.head)).toEqual(['first', 'third']);
    expect(ledger.state.jobs.get('job-other')?.prUrl).toBe('https://other.github/group/app/pull/7');
    expect(JSON.stringify({ result, logs })).not.toContain('synthetic marker');
  });

  it('defers later GitLab reads only on the host that returned 429', async () => {
    const ledger = new FakeLedger().job('job-throttle').job('job-same').job('job-other');
    const rows = [deliveredRow({ jobId: 'job-throttle', lanePath: '/same', branch: GITLAB_BRANCH }),
      deliveredRow({ jobId: 'job-same', lanePath: '/same', branch: GITLAB_BRANCH }),
      deliveredRow({ jobId: 'job-other', lanePath: '/other', branch: GITLAB_BRANCH })];
    const gitlab = vi.fn(async ({ repo }: GitLabDeliveredPrInput) => repo.host === GITLAB_ORIGIN.host
      ? { kind: 'failed' as const, reason: 'rate-limit' as const }
      : { kind: 'found' as const, pulls: [{ number: 17, url: 'https://gitlab.other.example/group/subgroup/app/-/merge_requests/17' }] });
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: { listPullsForHead: async () => [] }, gitlab,
      resolveRemote: (path) => path === '/same' ? GITLAB_ORIGIN : { ...GITLAB_ORIGIN, host: 'gitlab.other.example' },
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: rows }), ledger: ledger.port, ops,
      config: enabled({ 'delivered-pr-register': 'enforce' }) });
    expect(result).toMatchObject({ ok: false, failures: 1, refusals: 1, enforced: 1,
      lookupFailures: [{ job: 'job-throttle', provider: 'gitlab', reason: 'rate-limit' }] });
    expect(gitlab).toHaveBeenCalledTimes(2);
    expect(ledger.state.jobs.get('job-other')?.prUrl).toContain('gitlab.other.example');
  });

  it('a host-wide GitLab failure skips that host for the rest of the pass; a row failure does not', async () => {
    const other = 'gitlab.other.example';
    for (const reason of PR_LOOKUP_FAILURE_REASONS) {
      const ledger = new FakeLedger().job('job-first').job('job-same').job('job-other').job('job-github');
      const asked: string[] = [];
      const gitlab = async ({ repo }: GitLabDeliveredPrInput) => {
        asked.push(repo.host);
        return repo.host === GITLAB_ORIGIN.host
          ? { kind: 'failed' as const, reason }
          : { kind: 'found' as const, pulls: [{ number: 17, url: `https://${other}/group/subgroup/app/-/merge_requests/17` }] };
      };
      const ops = createSilasAutopilotOps({
        ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
        dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
        gh: { listPullsForHead: async ({ head }) => [{ number: 9, headRef: head, headSha: null, state: 'open', merged: false,
          mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/9' }] }, gitlab,
        resolveRemote: (path) => path === '/github' ? { host: 'github.com', owner: 'group', repo: 'app' }
          : path === '/other' ? { ...GITLAB_ORIGIN, host: other } : GITLAB_ORIGIN,
      });
      const logs: unknown[][] = [];
      const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [
        deliveredRow({ jobId: 'job-first', lanePath: '/same', branch: GITLAB_BRANCH }),
        deliveredRow({ jobId: 'job-same', lanePath: '/same-host-other-lane', branch: GITLAB_BRANCH }),
        deliveredRow({ jobId: 'job-other', lanePath: '/other', branch: GITLAB_BRANCH }),
        deliveredRow({ jobId: 'job-github', lanePath: '/github', branch: 'github-branch' }),
      ] }), ledger: ledger.port, ops, config: enabled({ 'delivered-pr-register': 'enforce' }), log: (...args) => logs.push(args) });
      // No GitLab failure, a missing glab included, skips a GitHub host.
      expect(ledger.state.jobs.get('job-github')?.prUrl, reason).toBe('https://github.com/group/app/pull/9');
      if (!HOST_WIDE_LOOKUP_FAILURES.has(reason)) {
        expect(asked, reason).toEqual([GITLAB_ORIGIN.host, GITLAB_ORIGIN.host, other]);
        expect(result, reason).toMatchObject({ failures: 2, refusals: 0, enforced: 2,
          lookupFailures: [{ job: 'job-first', reason }, { job: 'job-same', reason }] });
        continue;
      }
      // A missing glab speaks for every GitLab host; anything else for its own.
      const everyGitLabHost = reason === 'glab-missing';
      expect(asked, reason).toEqual(everyGitLabHost ? [GITLAB_ORIGIN.host] : [GITLAB_ORIGIN.host, other]);
      expect(result, reason).toMatchObject({ failures: 1, refusals: everyGitLabHost ? 2 : 1, enforced: everyGitLabHost ? 1 : 2,
        lookupFailures: [{ job: 'job-first', provider: 'gitlab', reason }] });
      expect(JSON.stringify(logs), reason).toContain(`this origin host already failed this pass (${reason})`);
      expect(ledger.state.jobs.get('job-other')?.prUrl ?? null, reason).toBe(everyGitLabHost ? null : `https://${other}/group/subgroup/app/-/merge_requests/17`);
    }
  });

  it('a skipped-origin refusal logs only the fixed reason vocabulary', async () => {
    const ledger = new FakeLedger().job('job-delivered');
    const { ops } = fakeOps({ listOpenPrsForHead: async () => ({ kind: 'refused', reason: 'skipped-origin',
      skippedFor: 'synthetic-port-text' as unknown as 'timeout' }) });
    const logs: unknown[][] = [];
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }), ledger: ledger.port, ops, log: (...args) => logs.push(args) });
    expect(result).toMatchObject({ refusals: 1, decisions: 0 });
    expect(JSON.stringify(logs)).toContain('this origin host already failed this pass (read-failed)');
    expect(JSON.stringify(logs)).not.toContain('synthetic-port-text');
  });

  it('a gh or glab run killed at its time bound is a timeout, and the next row on that host is never asked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gc-fake-cli-'));
    dirs.push(dir);
    const hung = writeFakeGlab(dir, 'hang');
    // The production runner with a short bound: its own kill path is under
    // test. Runs are counted in-process, before any child is spawned.
    const hangingRunner = defaultGhRunner(hung.path, { timeoutMs: 300, strictUtf8: true });
    const glabRuns: (readonly string[])[] = [];
    const glab: GhCommandRunner = async (args) => { glabRuns.push(args); return hangingRunner(args); };
    const ghRuns: string[] = [];
    const gh: GhCommandRunner = async (args) => {
      const host = args[args.indexOf('--hostname') + 1] ?? '';
      ghRuns.push(host);
      if (host === 'github.com') return hangingRunner(args);
      return { status: 0, stderr: '', stdout: JSON.stringify([{ number: 7, state: 'open', merged_at: null,
        html_url: 'https://other.github/group/app/pull/7', head: { ref: 'third', sha: null } }]) };
    };
    const ledger = new FakeLedger().job('job-hung').job('job-same-host').job('job-gh-hung').job('job-gh-same-host').job('job-gh-other');
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger: ledger as unknown as LedgerApi, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (id, url) => { ledger.state.jobs.get(id)!.prUrl = url; return { prUrl: url }; } },
      gh: new GhCliApi(gh),
      gitlab: (input) => readGitLabDeliveredPrs(input, { run: glab }),
      resolveRemote: (path) => path.startsWith('/gitlab') ? GITLAB_ORIGIN
        : { host: path === '/gh-other' ? 'other.github' : 'github.com', owner: 'group', repo: 'app' },
    });
    const result = await runSilasAutopilot({ digest: digest({ deliveredWithoutPr: [
      deliveredRow({ jobId: 'job-hung', lanePath: '/gitlab', branch: GITLAB_BRANCH }),
      deliveredRow({ jobId: 'job-same-host', lanePath: '/gitlab-second-lane', branch: GITLAB_BRANCH }),
      deliveredRow({ jobId: 'job-gh-hung', lanePath: '/gh', branch: 'first' }),
      deliveredRow({ jobId: 'job-gh-same-host', lanePath: '/gh-second-lane', branch: 'second' }),
      deliveredRow({ jobId: 'job-gh-other', lanePath: '/gh-other', branch: 'third' }),
    ] }), ledger: ledger.port, ops, config: enabled({ 'delivered-pr-register': 'enforce' }) });
    expect(result).toMatchObject({ ok: false, failures: 2, refusals: 2, enforced: 1, lookupFailures: [
      { job: 'job-hung', provider: 'gitlab', reason: 'timeout' },
      { job: 'job-gh-hung', provider: 'github', reason: 'timeout' },
    ] });
    expect(glabRuns).toHaveLength(1);
    expect(ghRuns).toEqual(['github.com', 'other.github']);
    expect(ledger.state.jobs.get('job-same-host')?.prUrl).toBeNull();
    expect(ledger.state.jobs.get('job-gh-same-host')?.prUrl).toBeNull();
    expect(ledger.state.jobs.get('job-gh-other')?.prUrl).toBe('https://other.github/group/app/pull/7');
  });

  it('classifies a GitLab HTTP 429 without exposing the response body', async () => {
    const rig = gitlabDiscoveryRig([{ body: { message: 'synthetic-429-secret' }, status: 429 }]);
    const result = await rig.run();
    expect(result).toMatchObject({ ok: false, failures: 1, lookupFailures: [{ reason: 'rate-limit' }] });
    expect(JSON.stringify(result)).not.toContain('synthetic-429-secret');
    expect(rig.writes).toEqual([]);
  });

  it('rediscovers a failed GitLab delivery on a captured sweep and keeps logs and durable health credential-free', async () => {
    const ledger = newRealLedger();
    const first = ledger.addJob({ id: 'job-a-gitlab-retry', repo: 'app', title: 'first', baseBranch: 'main', briefing: 'x' });
    const later = ledger.addJob({ id: 'job-z-gh-later', repo: 'app', title: 'later', baseBranch: 'main', briefing: 'x' });
    for (const job of [later, first]) {
      ledger.setJobStatus(job.id, 'working');
      ledger.appendCustomEvent({ kind: 'job.delivered', jobId: job.id, payload: { sha: 'a'.repeat(40) } });
    }
    const lanes = {
      listWorktrees: (scope?: { jobId?: string }) => {
        const all = [
          { jobId: first.id, kind: 'job' as const, status: 'active' as const, path: '/gitlab', branch: GITLAB_BRANCH },
          { jobId: later.id, kind: 'job' as const, status: 'active' as const, path: '/github', branch: 'branch/later' },
        ];
        return scope?.jobId === undefined ? all : all.filter((lane) => lane.jobId === scope.jobId);
      },
    };
    const digestConfig = { stallThresholdMs: 1_800_000, directiveAt: 2, rebriefAt: 3, escalateAt: 4 };
    const compute = (trigger: string) => computeSilasDigest({ ledger, worktrees: lanes,
      blockersForRound: consolidatedBlockersFor(ledger), config: digestConfig, trigger });
    const marker = 'synthetic-gitlab-provider-secret-marker';
    let fail = true;
    const logs: unknown[] = [];
    const log = (level: string, msg: string, fields?: Record<string, unknown>): void => { logs.push({ level, msg, fields }); };
    const run: GhCommandRunner = async (args) => {
      if (!glabUrl(args).pathname.endsWith('/merge_requests')) return glabOutput(200, {}, { id: 701, path_with_namespace: GITLAB_PROJECT });
      return fail
        ? glabOutput(500, {}, { detail: `${marker}${'oversized'.repeat(5000)}` })
        : glabOutput(200, { 'X-Next-Page': '' }, [gitlabMr()]);
    };
    const service = new DispatchService({ ledger, worktrees: {} as never, spawner: {} as never });
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger, wave: waveStub(), registry: {} as never, worktrees: {} as never, dispatch: service,
      gh: { listPullsForHead: async ({ head }) => [{ number: 7, headRef: head, headSha: null, state: 'open', merged: false,
        mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' }] },
      gitlab: (input) => readGitLabDeliveredPrs(input, { run }),
      resolveRemote: (path) => path === '/gitlab' ? GITLAB_ORIGIN : { host: 'github.com', owner: 'group', repo: 'app' },
    });
    const hook = createSilasAutopilotHook({ ledger, config: enabled({ 'delivered-pr-register': 'enforce' }), ops, digest: compute, log });
    let capturedSweep: (() => void) | undefined;
    const driver = new SilasDriver({
      slot: { ensure: async () => { throw new Error('no model wake in this test'); }, viewFor: () => null } as never,
      ledger, worktrees: lanes,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      config: { enabled: true, sweepIntervalMs: 60_000, pollIntervalMs: 0, ...digestConfig,
        unchangedRewakeMs: 21_600_000, autopilot: enabled({ 'delivered-pr-register': 'enforce' }) },
      skills: [], setInterval: ((callback: () => void) => { capturedSweep = callback; return 1; }) as unknown as typeof setInterval,
      clearInterval: (() => {}) as never, onDeterministicPass: hook, log,
    });
    driver.start();
    try {
      expect((await compute('sweep')).deliveredWithoutPr.map((row) => row.jobId)).toEqual([first.id, later.id]);
      await driver.trigger({ kind: 'job.delivered', jobId: first.id });
      const events = ledger.listEvents({ limit: 500 });
      const failed = events.find((event) => event.kind === 'silas.reconcile-failed');
      expect(failed?.payload).toMatchObject({ ok: false, counts: { autopilot: { failures: 1,
        lookup_failures: [{ rule: 'delivered-pr-register', job: first.id, provider: 'gitlab', reason: 'read-failed' }] } } });
      expect(events.some((event) => event.kind === 'silas.reconcile')).toBe(false);
      expect(ledger.getJob(first.id)?.prUrl).toBeNull();
      expect(ledger.latestJobEvent(first.id, 'silas.pr-registered')).toBeNull();
      expect(ledger.getJob(later.id)?.prUrl).toBe('https://github.com/group/app/pull/7');
      expect(JSON.stringify({ events, logs })).not.toContain(marker);
      expect(JSON.stringify(failed?.payload).length).toBeLessThan(2000);
      expect((await compute('sweep')).deliveredWithoutPr.map((row) => row.jobId)).toContain(first.id);
      fail = false;
      expect(capturedSweep).toBeDefined();
      capturedSweep!();
      await vi.waitFor(() => expect(ledger.getJob(first.id)?.prUrl).toBe(GITLAB_URL));
      expect(ledger.latestJobEvent(first.id, 'silas.pr-registered')).not.toBeNull();
      expect(ledger.listEvents({ limit: 500 }).some((event) => event.kind === 'silas.reconcile')).toBe(true);
      expect(JSON.stringify({ events: ledger.listEvents({ limit: 500 }), logs })).not.toContain(marker);
    } finally {
      driver.stop();
    }
  });

  it('persists safe failed-pass attribution through the real driver and retries on a later pass', async () => {
    const ledger = newRealLedger();
    const first = ledger.addJob({ id: 'job-read-first', repo: 'app', title: 'first', baseBranch: 'main', briefing: 'x' });
    const later = ledger.addJob({ id: 'job-read-later', repo: 'app', title: 'later', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(first.id, 'working');
    ledger.setJobStatus(later.id, 'working');
    const rows = [deliveredRow({ jobId: first.id, branch: 'branch/first' }), deliveredRow({ jobId: later.id, branch: 'branch/later' })];
    const marker = 'synthetic-credential-appears-only-in-provider-exception';
    let firstFails = true;
    const logs: unknown[] = [];
    const log = (level: string, msg: string, fields?: Record<string, unknown>): void => { logs.push({ level, msg, fields }); };
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger, wave: waveStub(), registry: {} as never, worktrees: {} as never,
      dispatch: { recordPr: (jobId, url) => ledger.setJobPr(jobId, url) },
      gh: { listPullsForHead: async ({ head }) => {
        if (head === 'branch/first' && firstFails) throw new Error(`${marker}${'oversized'.repeat(5000)}`);
        return [{ number: 7, headRef: head, headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/group/app/pull/7' }];
      } },
      resolveRemote: () => ({ host: 'github.com', owner: 'group', repo: 'app' }),
    });
    const hook = createSilasAutopilotHook({ ledger, config: enabled({ 'delivered-pr-register': 'enforce' }), ops, digest: async () => digest({ deliveredWithoutPr: rows }), log });
    const driver = new SilasDriver({
      slot: { ensure: async () => { throw new Error('no model wake in this test'); }, viewFor: () => null } as never,
      ledger, worktrees: { listWorktrees: () => [] } as never,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      config: { enabled: true, sweepIntervalMs: 60_000, pollIntervalMs: 0, directiveAt: 2, rebriefAt: 3, escalateAt: 4,
        stallThresholdMs: 1_800_000, unchangedRewakeMs: 21_600_000, autopilot: enabled({ 'delivered-pr-register': 'enforce' }) },
      skills: [], now: () => 0, setInterval: (() => 1) as unknown as typeof setInterval, clearInterval: (() => {}) as never,
      onDeterministicPass: composeDeterministicPass(async () => ({ ok: true }), hook), log,
    });
    await driver.trigger({ kind: 'job.delivered', jobId: first.id });
    const events = ledger.listEvents({ limit: 500 });
    const failed = events.find((event) => event.kind === 'silas.reconcile-failed');
    expect(failed?.payload).toMatchObject({
      ok: false, counts: { autopilot: { failures: 1, lookup_failures: [{ rule: 'delivered-pr-register', job: first.id, provider: 'github', reason: 'read-failed' }] } },
    });
    expect(events.some((event) => event.kind === 'silas.reconcile')).toBe(false);
    expect(ledger.getJob(first.id)?.prUrl).toBeNull();
    expect(ledger.latestJobEvent(first.id, 'silas.pr-registered')).toBeNull();
    expect(ledger.getJob(later.id)?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent(later.id, 'silas.pr-registered')).not.toBeNull();
    const surfaces = JSON.stringify({ events, logs });
    expect(surfaces).not.toContain(marker);
    expect(JSON.stringify(failed?.payload).length).toBeLessThan(2000);

    firstFails = false;
    await driver.trigger({ kind: 'job.delivered', jobId: first.id });
    expect(ledger.getJob(first.id)?.prUrl).toBe('https://github.com/group/app/pull/7');
    expect(ledger.latestJobEvent(first.id, 'silas.pr-registered')).not.toBeNull();
    expect(ledger.listEvents({ limit: 500 }).some((event) => event.kind === 'silas.reconcile')).toBe(true);
    driver.stop();
  });
});

// ------------------------------------------------------------------
// Ownership fences
// ------------------------------------------------------------------

describe('ownership fences leave the row for LLM Silas', () => {
  it('refuses while a live directive, a pending re-brief or a recovery hold owns the lane', async () => {
    for (const fence of ['liveDirectiveJobs', 'pendingRebriefJobs', 'recoveryHoldJobs'] as const) {
      const ledger = new FakeLedger().job('job-verdict', 'in-review');
      ledger.state[fence].push('job-verdict');
      const { ops, calls } = fakeOps();
      const result = await runSilasAutopilot({
        digest: digest({ verdictsAwaitingDirective: [verdictRow()] }),
        config: enabled({ 'verdict-rung-directive': 'enforce' }),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions, fence).toBe(0);
      expect(result.refusals, fence).toBe(1);
      expect(calls, fence).toEqual([]);
    }
  });

  it('refuses on a terminal lane', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'merged');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });
});

// ------------------------------------------------------------------
// The ops binding's receipts
// ------------------------------------------------------------------

describe('the production ops binding writes receipts that carry rule_id and source', () => {
  const tempLedger = (): LedgerApi => {
    const dir = mkdtempSync(join(tmpdir(), 'autopilot-ops-'));
    dirs.push(dir);
    return new LedgerApi(new LedgerDb(dir).handle, {});
  };

  it('silas.pr-registered carries the rule id and the autopilot source', async () => {
    const ledger = tempLedger();
    const job = ledger.addJob({ id: 'job-pr', repo: 'gru-command', title: 'pr', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => undefined, requestReview: async () => Promise.reject(new Error('unused')) },
      registry: {} as never,
      worktrees: {} as never,
      dispatch: {
        recordPr: (jobId, url) => {
          expect(jobId).toBe(job.id);
          return { prUrl: url };
        },
      },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => ({ host: 'github.com', owner: 'example-org', repo: 'sample' }),
    });
    await ops.registerPr({ jobId: job.id, url: 'https://github.com/example-org/sample/pull/9', ruleId: 'delivered-pr-register',
      origin: { repoPath: '/synthetic/lane', repo: { host: 'github.com', owner: 'example-org', repo: 'sample' } } });
    const receipt = ledger.latestJobEvent(job.id, 'silas.pr-registered');
    expect(receipt?.payload).toMatchObject({
      url: 'https://github.com/example-org/sample/pull/9',
      rule_id: 'delivered-pr-register',
      source: AUTOPILOT_SOURCE,
    });
  });

  it('silas.lane-released carries the rule id and the autopilot source, and a paused release mints nothing', async () => {
    const ledger = tempLedger();
    const job = ledger.addJob({ id: 'job-lane', repo: 'gru-command', title: 'lane', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    let swept = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => undefined, requestReview: async () => Promise.reject(new Error('unused')) },
      registry: {} as never,
      worktrees: {
        listWorktrees: () => [{ id: job.id, jobId: job.id, kind: 'job', status: 'active', branch: 'gru/lane', path: '/tmp/lane' }],
        release: async () => {
          swept = true;
          return { status: 'swept', preserved: null, branch: 'none', freshHead: 'a'.repeat(40) };
        },
      } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' });
    expect(swept).toBe(true);
    expect(ledger.latestJobEvent(job.id, 'silas.lane-released')?.payload).toMatchObject({
      rule_id: 'sweep-ack',
      source: AUTOPILOT_SOURCE,
    });

    const pausedLedger = tempLedger();
    const pausedJob = pausedLedger.addJob({ id: 'job-paused', repo: 'gru-command', title: 'p', baseBranch: 'main', briefing: 'x' });
    pausedLedger.setJobStatus(pausedJob.id, 'working');
    pausedLedger.setJobStatus(pausedJob.id, 'done');
    const pausedOps = createSilasAutopilotOps({
      ...nativeSeams,
      ledger: pausedLedger,
      wave: { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => undefined, requestReview: async () => Promise.reject(new Error('unused')) },
      registry: {} as never,
      worktrees: {
        listWorktrees: () => [{ id: pausedJob.id, jobId: pausedJob.id, kind: 'job', status: 'active', branch: 'gru/p', path: '/tmp/p' }],
        release: async () => ({ status: 'paused', processes: [], preserved: null, note: 'a process is using the tree' }),
      } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(pausedOps.releaseLane({ jobId: pausedJob.id, ruleId: 'sweep-ack' })).rejects.toThrow(/paused/);
    expect(pausedLedger.latestJobEvent(pausedJob.id, 'silas.lane-released')).toBeNull();
  });

  it('refuses a non-terminal lane and a live child worker before releasing anything', async () => {
    const ledger = tempLedger();
    const job = ledger.addJob({ id: 'job-live', repo: 'gru-command', title: 'live', baseBranch: 'main', briefing: 'x' });
    const release = vi.fn();
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => undefined, requestReview: async () => Promise.reject(new Error('unused')) },
      registry: {} as never,
      worktrees: { listWorktrees: () => [], release } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(ops.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' })).rejects.toThrow(/only terminal lanes/);
    expect(release).not.toHaveBeenCalled();
  });

  it('resolves the pull list through the gh port from the lane remote, never a shell call', async () => {
    const ledger = tempLedger();
    const asked: { head: string }[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => undefined, requestReview: async () => Promise.reject(new Error('unused')) },
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: {
        listPullsForHead: async (input) => {
          asked.push({ head: input.head });
          return [
            { number: 4, headRef: 'gru/lane', headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/mssoka/gru-command/pull/4' },
            { number: 5, headRef: 'gru/lane', headSha: null, state: 'closed', merged: false, mergeableState: null, mergeCommitSha: null, url: 'https://github.com/mssoka/gru-command/pull/5' },
            { number: 6, headRef: 'gru/lane', headSha: null, state: 'open', merged: false, mergeableState: null, mergeCommitSha: null, url: null },
          ];
        },
      },
      resolveRemote: () => ({ host: 'github.com', owner: 'example-org', repo: 'gru-command' }),
    });
    await expect(ops.listOpenPrsForHead({ repoPath: '/tmp/lane', branch: 'gru/lane' })).resolves.toEqual({
      kind: 'found',
      origin: { repoPath: '/tmp/lane', repo: { host: 'github.com', owner: 'example-org', repo: 'gru-command' } },
      pulls: [{ number: 4, url: 'https://github.com/mssoka/gru-command/pull/4' }],
    });
    expect(asked).toEqual([{ head: 'gru/lane' }]);
  });
});

// ------------------------------------------------------------------
// Fix-round regressions (issue #243 review H1/M1/M2/M4/M5/H5/M6)
// ------------------------------------------------------------------

describe('pass budget, planner side effects and ownership fences', () => {
  it('off runs NO planner: an off delivered-pr-register makes no GitHub lookup (H5)', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'delivered');
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => {
        throw new Error('the off family must not reach GitHub');
      },
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'off' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(calls).toEqual([]);
  });

  it('the budget is applied before planning: a surplus row performs no lookup (M6)', async () => {
    const rows = Array.from({ length: 25 }, (_, index) => deliveredRow({ jobId: `job-${index}` }));
    const ledger = new FakeLedger();
    for (const row of rows) ledger.job(row.jobId, 'delivered');
    let lookups = 0;
    const { ops } = fakeOps({
      listOpenPrsForHead: async () => {
        lookups += 1;
        return { kind: 'found', pulls: [{ number: 1, url: 'https://github.com/mssoka/gru-command/pull/1' }] };
      },
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: rows }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(20);
    expect(lookups).toBe(20);
  });

  it('carries the verdict blocker_fingerprint on the directive (M4)', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    const { ops, calls } = fakeOps();
    await runSilasAutopilot({
      digest: digest({ verdictsAwaitingDirective: [verdictRow()] }),
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(calls[0]?.input).toMatchObject({ blockerFingerprint: 'verdict:round-1' });
    expect(ledger.decisions()[0]?.payload).toMatchObject({
      would_call: { blocker_fingerprint: 'verdict:round-1' },
    });
  });

  it('refuses a verdict family while a verification is in flight on the lane (M2)', async () => {
    for (const rules of [
      { 'verdict-rung-directive': 'enforce' },
      { 'verdict-rung-rebrief': 'enforce' },
    ] as SilasAutopilotConfig['rules'][]) {
      const ledger = new FakeLedger().job('job-verdict', 'in-review');
      ledger.state.unsettledVerificationJobs.push('job-verdict');
      const { ops, calls } = fakeOps();
      const row = Object.hasOwn(rules, 'verdict-rung-rebrief')
        ? verdictRow({ recurringBlockers: [blocker({ advice: 'rebrief' })] })
        : verdictRow();
      const result = await runSilasAutopilot({
        digest: digest({ verdictsAwaitingDirective: [row] }),
        config: enabled(rules),
        ledger: ledger.port,
        ops,
      });
      expect(result.decisions).toBe(0);
      expect(result.refusals).toBe(1);
      expect(calls).toEqual([]);
    }
  });

  it('#680 M1 a lane under an open provider policy stop is terminal for every writer family: refused each pass, never sent, escalated in enforce mode only', async () => {
    for (const mode of ['enforce', 'dry-run'] as const) {
      for (const rule of ['verdict-rung-directive', 'verdict-rung-rebrief'] as const) {
        const ledger = new FakeLedger().job('job-verdict', 'in-review');
        ledger.state.policyStops.set('job-verdict', { agentId: 'minion-refused', stopSeq: 41 });
        const { ops, calls } = fakeOps();
        const row = rule === 'verdict-rung-rebrief' ? verdictRow({ recurringBlockers: [blocker({ advice: 'rebrief' })] }) : verdictRow();
        for (let pass = 0; pass < 2; pass += 1) {
          const result = await runSilasAutopilot({ digest: digest({ verdictsAwaitingDirective: [row] }), config: enabled({ [rule]: mode }), ledger: ledger.port, ops });
          expect(result, `${mode} ${rule} pass ${String(pass)}`).toMatchObject({ decisions: 0, refusals: 1, failures: 0 });
        }
        expect(ledger.decisions(), `${mode} ${rule}`).toEqual([]);
        // Never sent or retried; the (idempotent) escalation is asked only in enforce mode.
        expect(calls.map((call) => call.method), `${mode} ${rule}`)
          .toEqual(mode === 'enforce' ? ['escalatePolicyStoppedLane', 'escalatePolicyStoppedLane'] : []);
        if (mode === 'enforce') expect(calls[0]?.input).toEqual({ jobId: 'job-verdict', agentId: 'minion-refused', stopSeq: 41, ruleId: rule });
      }
    }
  });

  it('refuses a stale PR registration when a concurrent writer registered during the lookup (M5)', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'delivered');
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => {
        // Another writer wins the network window.
        ledger.state.jobs.get('job-delivered')!.prUrl = 'https://github.com/mssoka/gru-command/pull/99';
        return { kind: 'found', pulls: [{ number: 12, url: 'https://github.com/mssoka/gru-command/pull/12' }] };
      },
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls.map((call) => call.method)).toEqual(['listOpenPrsForHead']);
  });
});

describe('decision-memory holds (#218) fence the autopilot (issue #243 M1)', () => {
  it('refuses pr-conflict-rebase when an active hold covers the conflicting head', async () => {
    const head = 'b'.repeat(40);
    const ledger = new FakeLedger().job('job-conflict', 'working');
    ledger.state.heldDecisions.push({
      id: 'decision-1',
      subject: 'job:job-conflict',
      signal: 'pr-conflict',
      basis: `pr-conflict:${head}`,
    });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses a verdict family when an active hold covers the consumed round', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    ledger.state.heldDecisions.push({
      id: 'decision-2',
      subject: 'job:job-verdict',
      signal: 'verdict-rung-directive',
      basis: 'verdict:round-1',
    });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ verdictsAwaitingDirective: [verdictRow()] }),
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('does not defer for a hold that covers another signal', async () => {
    const ledger = new FakeLedger().job('job-verdict', 'in-review');
    ledger.state.heldDecisions.push({
      id: 'decision-3',
      subject: 'job:job-verdict',
      signal: 'pr-conflict',
      basis: null,
    });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ verdictsAwaitingDirective: [verdictRow()] }),
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(1);
    expect(calls).toHaveLength(1);
  });
});

// ------------------------------------------------------------------
// Production ops composition (issue #243 H1/H2/M3/M9/M10)
// ------------------------------------------------------------------

const FAKE_CAPS: AgentCapabilities = {
  streaming: true,
  steer: 'native',
  resume: 'file',
  images: false,
  thinking: false,
  thinkingLevelControl: false,
  followUp: false,
};

function idleHandle(id: string, opts: { fail?: Error } = {}): AgentHandle {
  return {
    id,
    role: 'minion',
    sessionFile: null,
    async prompt() {
      if (opts.fail !== undefined) throw opts.fail;
    },
    capabilities: FAKE_CAPS,
    async steer() {},
    async followUp() {},
    subscribe() {
      return () => {};
    },
    health() {
      return { state: 'idle' as const, lastActivity: null, sessionFile: null };
    },
    async dispose() {},
  } satisfies AgentHandle;
}

/** A real job lane (a git worktree on its own branch) — the native directive
 * executor refuses fresh effects without a registered, checked-out lane. */
async function nativeLanes(jobId: string, ledger: LedgerApi): Promise<InMemoryWorktreePort> {
  const repo = makeFixtureRepo();
  repos.push(repo);
  const laneRoot = mkdtempSync(join(tmpdir(), 'autopilot-native-lanes-'));
  dirs.push(laneRoot);
  const lanes = new InMemoryWorktreePort(laneRoot, ledger);
  await lanes.createJobWorktree({ repoPath: repo.path, jobId });
  return lanes;
}

/** Wrap a fake handle with the native directive attestation the production
 * runtime provides, bound to the job lane's cwd. */
function nativeHandle(base: AgentHandle, lanes: InMemoryWorktreePort, jobId: string): AgentHandle {
  const lane = lanes.listWorktrees({ jobId })[0]!;
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-native-session-'));
  dirs.push(dir);
  return withNativeDirectiveFixture(base, join(dir, `${base.id}.jsonl`), () => {}, () => null, lane.path);
}

function newRealLedger(): LedgerApi {
  const dir = mkdtempSync(join(tmpdir(), 'autopilot-ops-real-'));
  dirs.push(dir);
  return new LedgerApi(new LedgerDb(dir).handle, {});
}

const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function waveStub(overrides: {
  assertWriterAdmissible?: (jobId: string) => void;
  clearLaneForWriter?: (input: { readonly jobId: string; readonly writer: string }) => Promise<unknown>;
  requestReview?: SilasAutopilotOpsDeps['wave']['requestReview'];
} = {}) {
  return {
    assertWriterAdmissible: overrides.assertWriterAdmissible ?? ((): void => {}),
    clearLaneForWriter: overrides.clearLaneForWriter ?? (async (): Promise<unknown> => undefined),
    requestReview: overrides.requestReview ?? (async (): Promise<never> => {
      throw new Error('unused');
    }),
  };
}

describe('the production ops binding re-proves writer admission (issue #243 H1)', () => {
  it('refuses a directive on a lane a live review owns — no intent, no supersession', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-h1', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'in-review');
    let superseded = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: {
        assertWriterAdmissible: () => {
          throw new ReviewInProgressError(job.id, ['round-live']);
        },
        clearLaneForWriter: async () => {
          superseded = true;
          return undefined;
        },
        requestReview: async (): Promise<never> => {
          throw new Error('unused');
        },
      },
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.sendDirective({ jobId: job.id, directive: 'fix', ruleId: 'verdict-rung-directive', sourceRoundId: 'round-live' }),
    ).rejects.toThrow(/live review owns this lane/);
    expect(superseded).toBe(false);
    expect(ledger.listPendingDirectives({ jobId: job.id })).toHaveLength(0);
  });

  it('refuses a re-brief on a lane a live review owns — no supersession', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-h1b', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'in-review');
    let superseded = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: {
        assertWriterAdmissible: () => {
          throw new ReviewInProgressError(job.id, ['round-live']);
        },
        clearLaneForWriter: async () => {
          superseded = true;
          return undefined;
        },
        requestReview: async (): Promise<never> => {
          throw new Error('unused');
        },
      },
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.sendRebrief({ jobId: job.id, note: 'try again', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'round-live' }),
    ).rejects.toThrow(/live review owns this lane/);
    expect(superseded).toBe(false);
    expect(ledger.listPendingRebriefs({ jobId: job.id })).toHaveLength(0);
  });
});

describe('the production directive settlement keeps unknown admission live (issue #243 H2/M9)', () => {
  it('keeps a directive live (reconcile, never failed) when admission is unknown', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-h2', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.registerAgent({ id: 'min-h2', role: 'minion', jobId: job.id });
    const handle = idleHandle('min-h2', { fail: new Error('transport dropped after the prompt call') });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: { listWorktrees: () => [] } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      retrySettlement: async () => 'exhausted',
    });
    await ops.sendDirective({
      jobId: job.id,
      directive: 'fix it',
      ruleId: 'verdict-rung-directive',
      sourceRoundId: 'round-h2',
    });
    await vi.waitFor(() => expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.attempts).toBeGreaterThan(0));
    const intent = ledger.listPendingDirectives({ jobId: job.id })[0]!;
    expect(intent.state).not.toBe('failed');
    expect(intent.failReason).toMatch(/^reconcile:/u);
    expect(ledger.latestJobEvent(job.id, 'silas.directive-failed')).toBeNull();
  });

  it('settles a delivered directive on the real ledger with rule_id, source and revision', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'autopilot-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-m9', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    const handle = nativeHandle(idleHandle('min-m9'), lanes, job.id);
    ledger.registerAgent({ id: 'min-m9', role: 'minion', jobId: job.id, sessionFile: handle.sessionFile });
    ledger.setAgentState('min-m9', 'idle');
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async (target) => { await target.dispose(); } },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendDirective({
      jobId: job.id,
      directive: 'fix it',
      ruleId: 'verdict-rung-directive',
      sourceRoundId: 'round-m9',
      blockerFingerprint: 'verdict:round-m9',
    });
    await vi.waitFor(() => expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.state).toBe('settled'));
    expect(ledger.latestJobEvent(job.id, 'silas.directive-sent')?.payload).toMatchObject({
      rule_id: 'verdict-rung-directive',
      source: AUTOPILOT_SOURCE,
      blocker_fingerprint: 'verdict:round-m9',
      source_round_id: 'round-m9',
    });
    expect(ledger.latestJobEvent(job.id, 'job.delivered')?.payload).toMatchObject({
      source: 'silas-directive',
      request_id: ledger.listPendingDirectives({ jobId: job.id })[0]?.requestId,
    });
    expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.state).toBe('settled');
  });

  it('carries a pending material amendment into the turn and stamps its revision (H3)', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'autopilot-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-h3', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'original' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    const prompted: string[] = [];
    const handle = nativeHandle({
      ...idleHandle('min-h3'),
      async prompt(text: string) {
        prompted.push(text);
      },
    }, lanes, job.id);
    ledger.registerAgent({ id: 'min-h3', role: 'minion', jobId: job.id, sessionFile: handle.sessionFile });
    ledger.setAgentState('min-h3', 'idle');
    const amendment = ledger.addJobAmendment({
      jobId: job.id,
      body: 'ALSO: fix the retry path before you push.',
      effect: 'material',
      approval: { by: 'owner', reference: 'fixture-approval-h3' },
      expectedContractSha256: ledger.effectiveContract(job.id)!.contractSha256,
    });
    expect(amendment.status).toBe('accepted');
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async (target) => { await target.dispose(); } },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendDirective({
      jobId: job.id,
      directive: 'fix the blocker',
      ruleId: 'verdict-rung-directive',
      sourceRoundId: 'round-h3',
    });
    await vi.waitFor(() => expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.state).toBe('settled'));
    // The approved amendment body travels ONCE with the directive turn…
    expect(prompted.join('\n')).toContain('ALSO: fix the retry path before you push.');
    // …and the delivery that settles the turn stamps that exact revision.
    expect(ledger.latestJobEvent(job.id, 'job.delivered')?.payload).toMatchObject({ work_revision: 1 });
  });
});

describe('the production re-brief finalization carries autopilot provenance (issue #243 M3/M10)', () => {
  it('replays rule_id and source onto the durable silas.rebrief receipt', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'autopilot-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-m10', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    const handle = nativeHandle(idleHandle('fresh-m10'), lanes, job.id);
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => null, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendRebrief({
      jobId: job.id,
      note: 'same blocker three rounds; change the approach',
      ruleId: 'verdict-rung-rebrief',
      sourceRoundId: 'round-m10',
    });
    await vi.waitFor(() => expect(ledger.latestJobEvent(job.id, 'silas.rebrief')).not.toBeNull());
    expect(ledger.latestJobEvent(job.id, 'silas.rebrief')?.payload).toMatchObject({
      rule_id: 'verdict-rung-rebrief',
      source_round_id: 'round-m10',
      source: AUTOPILOT_SOURCE,
    });
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
  });
});

// ------------------------------------------------------------------
// Verification gaps M7/M8 (issue #243)
// ------------------------------------------------------------------

describe('the round-report extractor feeds the autopilot (issue #243 M8)', () => {
  it('a recommended_fix in the consolidated report reaches the templated directive', async () => {
    const artifactDir = mkdtempSync(join(tmpdir(), 'autopilot-artifacts-'));
    dirs.push(artifactDir);
    writeFileSync(
      join(artifactDir, 'consolidated.json'),
      JSON.stringify({
        findings: [
          {
            category: 'correctness',
            title: 'The gate is skipped on retry',
            location: 'src/dispatch/gate.ts:42',
            severity: 'blocker',
            recommended_fix: 'Re-check the guard before the retry path',
          },
        ],
      }),
    );
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-m8', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'in-review');
    const round = ledger.addRound({ jobId: job.id, targetRef: 'a'.repeat(40) });
    ledger.appendCustomEvent({
      kind: 'round.perkins-review',
      roundId: round.id,
      jobId: job.id,
      payload: { artifactDirectory: artifactDir },
    });
    ledger.setRoundStatus(round.id, 'live');
    ledger.setRoundVerdict(round.id, 'changes-requested');
    const measured = await computeSilasDigest({
      ledger,
      config: { stallThresholdMs: 1_800_000, directiveAt: 2, rebriefAt: 3, escalateAt: 4 },
      blockersForRound: consolidatedBlockersFor(ledger),
      trigger: 'sweep',
      now: () => 0,
    });
    expect(measured.verdictsAwaitingDirective[0]?.recurringBlockers[0]?.recommendedFix).toBe(
      'Re-check the guard before the retry path',
    );
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: measured,
      config: enabled({ 'verdict-rung-directive': 'enforce' }),
      ledger: ledger as unknown as AutopilotLedger,
      ops,
    });
    expect(result.decisions).toBe(1);
    const directive = String(calls.find((call) => call.method === 'sendDirective')?.input['directive']);
    expect(directive).toContain('Recommended fix: Re-check the guard before the retry path');
  });
});

describe('the production autopilot hook runs inside a driver trigger (issue #243 M7)', () => {
  it('a driver trigger executes createSilasAutopilotHook before any model wake', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-m7', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    const released: string[] = [];
    const hook = createSilasAutopilotHook({
      ledger: ledger as unknown as AutopilotLedger,
      config: { enabled: true, defaultMode: 'dry-run', rules: { 'sweep-ack': 'enforce' } },
      ops: {
        listOpenPrsForHead: async () => ({ kind: 'found', pulls: [] }),
        registerPr: async () => {},
        triggerReview: async () => {},
        sendDirective: async () => {},
        sendRebrief: async () => {},
        escalatePolicyStoppedLane: () => {},
        releaseLane: async ({ jobId: releasedJobId }) => {
          released.push(releasedJobId);
        },
      },
      digest: async () => digest({ releaseEligible: [releaseRow({ jobId: job.id })] }),
    });
    let slotWakes = 0;
    const driver = new SilasDriver({
      slot: {
        ensure: async () => {
          slotWakes += 1;
          throw new Error('no model wake in this composition test');
        },
        viewFor: () => null,
      } as never,
      ledger: ledger as never,
      worktrees: { listWorktrees: () => [] } as never,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      config: {
        enabled: true,
        sweepIntervalMs: 60_000,
        pollIntervalMs: 0,
        directiveAt: 2,
        rebriefAt: 3,
        escalateAt: 4,
        stallThresholdMs: 1_800_000,
        unchangedRewakeMs: 21_600_000,
        autopilot: { enabled: true, defaultMode: 'dry-run', rules: { 'sweep-ack': 'enforce' } },
      },
      skills: [],
      now: () => 0,
      setInterval: (() => 1) as unknown as typeof setInterval,
      clearInterval: (() => {}) as never,
      onDeterministicPass: hook,
    });
    await driver.trigger({ kind: 'job.delivered', jobId: job.id });
    expect(released).toEqual([job.id]);
    expect(ledger.listEvents({ limit: 500 }).some((event) => event.kind === 'silas.reconcile')).toBe(true);
    // The driver's OWN digest for this job is empty: with the hook having
    // handled the row, no model wake happens (issue #243 H7).
    expect(slotWakes).toBe(0);
  });
});

// ------------------------------------------------------------------
// Round-2 findings (issue #243 R2-H1..H9, R2-M1..M4)
// ------------------------------------------------------------------

describe('R2-H1 decision holds cover sweep-ack and delivered-pr-register', () => {
  it('refuses sweep-ack while an active hold covers the release', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    ledger.state.heldDecisions.push({ id: 'd-sweep', subject: 'job:job-release', signal: 'sweep-ack', basis: null });
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses delivered-pr-register while an active hold covers the delivered head', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'delivered');
    ledger.state.heldDecisions.push({
      id: 'd-reg',
      subject: 'job:job-delivered',
      signal: 'delivered-pr-register',
      basis: null,
    });
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => ({ kind: 'found', pulls: [{ number: 1, url: 'https://github.com/mssoka/gru-command/pull/1' }] }),
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('the ops final mutation boundary re-proves the sweep-ack hold before touching the lane', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h1-sweep', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    ledger.recordDecision({
      subject: `job:${job.id}`,
      decision: 'hold',
      covers: ['sweep-ack'],
      by: 'owner',
      reason: 'owner-held custody',
    });
    let released = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {
        listWorktrees: () => [{ id: job.id, jobId: job.id, kind: 'job', status: 'active', branch: 'gru/x', path: process.cwd() }],
        release: async () => {
          released = true;
          return { status: 'swept', preserved: null, branch: 'none', freshHead: 'a'.repeat(40) };
        },
      } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(ops.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' })).rejects.toThrow(/an active decision/);
    expect(released).toBe(false);
  });

  it('the ops registration boundary re-proves the delivered-pr-register hold', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h1-reg', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.recordDecision({
      subject: `job:${job.id}`,
      decision: 'hold',
      covers: ['delivered-pr-register'],
      by: 'owner',
      reason: 'owner-held registration',
    });
    let linked = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: {
        recordPr: () => {
          linked = true;
          return { prUrl: 'https://github.com/mssoka/gru-command/pull/1' };
        },
      },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.registerPr({ jobId: job.id, url: 'https://github.com/mssoka/gru-command/pull/1', ruleId: 'delivered-pr-register' }),
    ).rejects.toThrow(/an active decision/);
    expect(linked).toBe(false);
  });
});

describe('R2-H2 verification ownership fences the conflict writer', () => {
  it('refuses the conflict planner while a verification is in flight', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'working');
    ledger.state.unsettledVerificationJobs.push('job-conflict');
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('the ops directive boundary refuses while a verification is in flight (real ledger)', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h2', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.appendCustomEvent({
      kind: 'verification.requested',
      jobId: job.id,
      payload: { scope: 'full', run_id: 'run-r2h2', head: 'a'.repeat(40) },
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.sendDirective({
        jobId: job.id,
        directive: 'x',
        ruleId: 'pr-conflict-rebase',
        blockerFingerprint: `pr-conflict:${'b'.repeat(40)}`,
      }),
    ).rejects.toThrow(/verification is already in flight/);
    expect(ledger.listPendingDirectives({ jobId: job.id })).toHaveLength(0);
  });
});

describe('R2-H3 a stale re-brief never replaces a newer pending request', () => {
  it('refuses when a newer re-brief generation is already admitted', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h3', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    // A newer request admitted during this producer's awaited supersession.
    const newer = ledger.beginRebriefIntent({
      jobId: job.id,
      note: 'newer admitted request',
      holder: 'silas-ops',
      sourceContext: { ruleId: 'verdict-rung-rebrief', sourceRoundId: 'round-newer' },
    }).record;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.sendRebrief({ jobId: job.id, note: 'stale request', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'round-stale' }),
    ).rejects.toThrow(/is already live/);
    // The newer generation survives byte-for-byte.
    expect(ledger.getDirective(newer.requestId)?.state).toBe(newer.state);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 }).map((row) => row.requestId))
      .toEqual([newer.requestId]);
  });
});

describe('R2-H4 clean-abort carries the proved head through admission (real ledger)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const seedCleanAbort = (ledger: LedgerApi, jobId: string): { readonly jobId: string; readonly roundId: string } => {
    const job = ledger.addJob({ id: jobId, repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'in-review');
    const round = ledger.addRound({ jobId: job.id, targetRef: A });
    ledger.setRoundStatus(round.id, 'aborted');
    ledger.appendCustomEvent({
      kind: 'round.perkins-incomplete',
      roundId: round.id,
      jobId: job.id,
      payload: { reason: 'service_restart' },
    });
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: job.id, payload: { sha: A } });
    return { jobId: job.id, roundId: round.id };
  };

  it('forwards the proved head A and refuses when a newer delivery B landed', async () => {
    const ledger = newRealLedger();
    const { jobId, roundId } = seedCleanAbort(ledger, 'job-r2h4');
    const captured: Record<string, unknown>[] = [];
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub({
        requestReview: (async (input: Record<string, unknown>) => {
          captured.push({ ...input });
          return { route: 'queued', jobId, requestSeq: 1, run: Promise.resolve() };
        }) as unknown as SilasAutopilotOpsDeps['wave']['requestReview'],
      }),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.triggerReview({
      jobId,
      ruleId: 'clean-abort-service-restart',
      sourceRoundId: roundId,
      targetRef: A,
      boundDeliveredSha: A,
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ targetRef: A, boundDeliveredSha: A });

    // A newer delivery B must make the re-arm refuse, never rebind B under
    // head A's abort provenance.
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId, payload: { sha: B } });
    await expect(
      ops.triggerReview({
        jobId,
        ruleId: 'clean-abort-service-restart',
        sourceRoundId: roundId,
        targetRef: A,
        boundDeliveredSha: A,
      }),
    ).rejects.toThrow(/not the latest service-restart abort|refusing to bind/);
  });
});

describe('R2-H5 the post-lookup / mutation boundary re-proves ownership', () => {
  it('refuses the planner when a re-brief lands during the GitHub lookup', async () => {
    const ledger = new FakeLedger().job('job-delivered', 'delivered');
    const { ops, calls } = fakeOps({
      listOpenPrsForHead: async () => {
        ledger.state.pendingRebriefJobs.push('job-delivered');
        return { kind: 'found', pulls: [{ number: 12, url: 'https://github.com/mssoka/gru-command/pull/12' }] };
      },
    });
    const result = await runSilasAutopilot({
      digest: digest({ deliveredWithoutPr: [deliveredRow()] }),
      config: enabled({ 'delivered-pr-register': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls.map((call) => call.method)).toEqual(['listOpenPrsForHead']);
  });

  it('the ops registration boundary refuses once the lane went terminal', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h5', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    let linked = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: {
        recordPr: () => {
          linked = true;
          return { prUrl: null };
        },
      },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.registerPr({ jobId: job.id, url: 'https://github.com/mssoka/gru-command/pull/9', ruleId: 'delivered-pr-register' }),
    ).rejects.toThrow(/no review is offered|already carries a PR|job is done/);
    expect(linked).toBe(false);
  });

  it('the ops registration boundary refuses while a verification is in flight (real ledger)', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h5v', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.appendCustomEvent({
      kind: 'verification.requested',
      jobId: job.id,
      payload: { scope: 'full', run_id: 'run-r2h5v', head: 'a'.repeat(40) },
    });
    let linked = false;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: {
        recordPr: () => {
          linked = true;
          return { prUrl: null };
        },
      },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(
      ops.registerPr({
        jobId: job.id,
        url: 'https://github.com/mssoka/gru-command/pull/9',
        ruleId: 'delivered-pr-register',
      }),
    ).rejects.toThrow(/verification is already in flight/);
    expect(linked).toBe(false);
  });
});

describe('R2-M1 review admission is awaited through admission', () => {
  const A_HEAD = 'a'.repeat(40);
  it('triggerReview does not settle until the wave admits the request, then records the receipt', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2m1', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'in-review');
    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((resolve) => {
      releaseReview = resolve;
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub({
        requestReview: (async () => {
          await reviewGate;
          return { route: 'perkins', round: { id: 'round-r2m1' } as never, run: Promise.resolve() as never };
        }) as unknown as SilasAutopilotOpsDeps['wave']['requestReview'],
      }),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    let settled = false;
    const call = ops
      .triggerReview({ jobId: job.id, ruleId: 'pr-review-trigger', targetRef: A_HEAD, boundDeliveredSha: A_HEAD })
      .then(() => {
        settled = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    // Admission is still pending: the producer must NOT have returned, or the
    // recomputed digest still offers the row and a model wake burns.
    expect(settled).toBe(false);
    expect(ledger.latestJobEvent(job.id, 'silas.review-triggered')).toBeNull();
    releaseReview();
    await call;
    expect(settled).toBe(true);
    expect(ledger.latestJobEvent(job.id, 'silas.review-triggered')?.payload).toMatchObject({
      route: 'perkins',
      round_id: 'round-r2m1',
    });
  });
});

describe('R2-M2 a failed enforced action fails the pass', () => {
  it('runSilasAutopilot reports ok:false when an action fails', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const { ops } = fakeOps({
      releaseLane: async () => {
        throw new Error('lane paused');
      },
    });
    const result = await runSilasAutopilot({
      digest: digest({ releaseEligible: [releaseRow()] }),
      config: enabled({ 'sweep-ack': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.failures).toBe(1);
    expect(result.ok).toBe(false);
  });

  it('the production hook propagates the unsuccessful result', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    const hook = createSilasAutopilotHook({
      ledger: ledger.port,
      config: enabled({ 'sweep-ack': 'enforce' }),
      ops: {
        listOpenPrsForHead: async () => ({ kind: 'found', pulls: [] }),
        registerPr: async () => {},
        triggerReview: async () => {},
        sendDirective: async () => {},
        sendRebrief: async () => {},
        escalatePolicyStoppedLane: () => {},
        releaseLane: async () => {
          throw new Error('lane paused');
        },
      },
      digest: async () => digest({ releaseEligible: [releaseRow()] }),
    });
    const outcome = (await hook({ trigger: 'sweep', wakeInFlight: false })) as { readonly ok: boolean };
    expect(outcome.ok).toBe(false);
  });
});

describe('R2-H9 service-stop ownership of directive/re-brief producers', () => {
  it('refuses to start a directive after the stop signal aborted', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h9a', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const stop = new AbortController();
    stop.abort();
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      stopSignal: stop.signal,
    });
    await expect(
      ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' }),
    ).rejects.toThrow(/service is stopping/);
    expect(ledger.listPendingDirectives({ jobId: job.id })).toHaveLength(0);
  });

  it('a queued producer whose stop signal aborts never starts, and drain joins it', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-r2h9b', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const lanes = await nativeLanes(job.id, ledger);
    const handle = nativeHandle(idleHandle('min-r2h9'), lanes, job.id);
    ledger.registerAgent({ id: 'min-r2h9', role: 'minion', jobId: job.id, sessionFile: handle.sessionFile });
    ledger.setAgentState('min-r2h9', 'idle');
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'hold the pool' });
    const stop = new AbortController();
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      workerGate: gate,
      stopSignal: stop.signal,
    });
    await ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' });
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
    stop.abort();
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(0));
    holder.release();
    const drained = await ops.drain();
    expect(drained.settled).toBe(true);
    // The prompt never ran: no sent receipt, and the request never failed
    // (fail-closed reconcile keeps it live for boot reconciliation).
    expect(ledger.latestJobEvent(job.id, 'silas.directive-sent')).toBeNull();
    const intent = ledger.listPendingDirectives({ jobId: job.id })[0];
    expect(intent?.state).not.toBe('failed');
  });
});

describe('sweep-ack custody: the autopilot mints no fabricated preservation evidence', () => {
  const custodyOps = (ledger: LedgerApi, release: () => Promise<WorktreeSweepResult>, status = 'active') =>
    createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {} as never,
      worktrees: {
        listWorktrees: () =>
          status === 'active'
            ? [{ id: 'job-custody', jobId: 'job-custody', kind: 'job', status: 'active', branch: 'gru/custody', path: '/tmp/custody' }]
            : [],
        release,
      } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });

  it('a paused (custody-preserving) release refuses and mints NO receipt', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-custody', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    const ops = custodyOps(ledger, async () => ({
      status: 'paused',
      processes: [],
      preserved: null,
      note: 'a process is using the tree',
    }) as WorktreeSweepResult);
    await expect(ops.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' })).rejects.toThrow(/paused/);
    expect(ledger.latestJobEvent(job.id, 'silas.lane-released')).toBeNull();
  });

  it('a successful release records its branch disposition and cannot be replayed', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-custody', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'done');
    let released = false;
    const ops = custodyOps(ledger, async () => {
      released = true;
      return { status: 'swept', preserved: { count: 2, destination: '/tmp/preserved' }, branch: 'retained', freshHead: 'a'.repeat(40) };
    });
    await ops.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' });
    expect(released).toBe(true);
    expect(ledger.latestJobEvent(job.id, 'silas.lane-released')?.payload).toMatchObject({
      worktree_id: 'job-custody',
      branch_disposition: 'retained',
      rule_id: 'sweep-ack',
      source: AUTOPILOT_SOURCE,
    });
    // The lane is gone; a replay cannot mint a second receipt.
    const replay = custodyOps(ledger, async () => {
      throw new Error('must not release twice');
    }, 'swept');
    await expect(replay.releaseLane({ jobId: job.id, ruleId: 'sweep-ack' })).rejects.toThrow(/no active job lane/);
    const receipts = ledger
      .listJobEvents(job.id)
      .filter((event) => event.kind === 'silas.lane-released');
    expect(receipts).toHaveLength(1);
  });
});

// ------------------------------------------------------------------
// R2-M4: the production ops + REAL WaveRunner admission/freeze seam
// ------------------------------------------------------------------

describe('R2-M4 production ops drive a REAL WaveRunner admission/freeze', () => {
  const makeRealWaveFixture = async (name: string): Promise<{
    readonly jobId: string;
    readonly deliveredSha: string;
    readonly liveHeadB: string;
    readonly artifacts: string;
    readonly ledger: LedgerApi;
    readonly port: GitReviewPort;
  }> => {
    const repo = makeFixtureRepo(name);
    repos.push(repo);
    repo.git(['checkout', '-b', 'feature/r2m4']);
    // A = the delivered/green head; B = the branch head it must NOT silently
    // freeze instead. A real branch advance is the exact "live head moved"
    // shape the ops forwarding must pin past.
    const deliveredSha = repo.commitFile('src/a.ts', 'export const a = 1;\n');
    const liveHeadB = repo.commitFile('src/b.ts', 'export const b = 2;\n');
    const root = mkdtempSync(join(tmpdir(), `r2m4-${name}-port-`));
    dirs.push(root);
    const artifacts = mkdtempSync(join(tmpdir(), `r2m4-${name}-art-`));
    dirs.push(artifacts);
    const ledger = newRealLedger();
    const port = new GitReviewPort(root, 'feature/r2m4', deliveredSha, ledger);
    const job = ledger.addJob({ id: name, repo: 'fixture', title: name, baseBranch: 'main', briefing: 'review this' });
    await port.createJobWorktree({ repoPath: repo.path, jobId: name });
    ledger.setJobStatus(job.id, 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: job.id, payload: { sha: deliveredSha } });
    return { jobId: name, deliveredSha, liveHeadB, artifacts, ledger, port };
  };

  const opsFor = (f: { readonly ledger: LedgerApi; readonly port: GitReviewPort }, wave: WaveRunner) =>
    createSilasAutopilotOps({
      ...nativeSeams,
      ledger: f.ledger,
      wave,
      registry: {} as never,
      worktrees: f.port,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });

  it('freezes the ops-supplied head A through real admission (positive control)', async () => {
    const f = await makeRealWaveFixture('r2m4-positive');
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => ({ ok: true as const, failures: [] }),
    });
    // The production pr-review-trigger arm now carries the M2 final green
    // guard: seed the usable green the planner would have seen.
    f.ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: f.jobId, payload: { sha: f.deliveredSha } });
    await opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
    });
    const rounds = f.ledger.listRounds(f.jobId);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.targetRef).toBe(f.deliveredSha);
    expect(rounds[0]?.targetRef).not.toBe(f.liveHeadB);
    expect(f.ledger.latestJobEvent(f.jobId, 'silas.review-triggered')?.payload).toMatchObject({ route: 'perkins' });
    await wave.shutdown();
  }, 60_000);

  it('refuses a delivered-head drift to B during real admission, arming no round (negative control)', async () => {
    const f = await makeRealWaveFixture('r2m4-stale');
    let releasePreflight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let preflightCalls = 0;
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => {
        preflightCalls += 1;
        await gate;
        return { ok: true as const, failures: [] };
      },
    });
    const call = opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
    });
    await vi.waitFor(() => expect(preflightCalls).toBe(1));
    // A newer delivery lands while the request sits inside the awaited
    // pre-flight — the controlled boundary immediately before the freeze.
    f.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: f.jobId, payload: { sha: f.liveHeadB } });
    releasePreflight();
    await expect(call).rejects.toThrow(/delivered head moved during review setup/);
    // The freeze-bound check runs after the round row exists, so the row is
    // created and then ABORTED — it is never armed, and its target is the
    // PROVED head A, never the drifted B. No suppression receipt lands.
    const rounds = f.ledger.listRounds(f.jobId);
    expect(rounds.length).toBeGreaterThanOrEqual(1);
    for (const round of rounds) {
      expect(round.status).toBe('aborted');
      expect(round.targetRef).toBe(f.deliveredSha);
    }
    expect(rounds.some((round) => round.targetRef === f.liveHeadB)).toBe(false);
    expect(f.ledger.latestJobEvent(f.jobId, 'silas.review-triggered')).toBeNull();
    await wave.shutdown();
  }, 60_000);

  it('refuses a delivery B injected during the FINAL post-freeze probe (issue #243 F-H7)', async () => {
    const f = await makeRealWaveFixture('fh7-stale');
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => ({ ok: true as const, failures: [] }),
      // The freeze observer runs AFTER the pre-probe bound check and BEFORE the
      // asynchronous advertised-tip probe. Injecting B here lands the drift in
      // exactly the window the branch-idle recheck cannot see (an explicitly
      // pinned SHA A stays immutable, so movement alone never catches it).
      reviewFreezeObserver: () => {
        f.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: f.jobId, payload: { sha: f.liveHeadB } });
      },
    });
    await expect(
      opsFor(f, wave).triggerReview({
        jobId: f.jobId,
        ruleId: 'pr-review-trigger',
        targetRef: f.deliveredSha,
        boundDeliveredSha: f.deliveredSha,
      }),
    ).rejects.toThrow(/bound delivered head moved during the final admission probe/);
    const rounds = f.ledger.listRounds(f.jobId);
    for (const round of rounds) {
      expect(round.status).toBe('aborted');
      expect(round.targetRef).not.toBe(f.liveHeadB);
    }
    expect(f.ledger.latestJobEvent(f.jobId, 'silas.review-triggered')).toBeNull();
    await wave.shutdown();
  }, 60_000);

  it('still arms when no delivery drift lands during the final probe (positive control)', async () => {
    const f = await makeRealWaveFixture('fh7-clean');
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => ({ ok: true as const, failures: [] }),
    });
    f.ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: f.jobId, payload: { sha: f.deliveredSha } });
    await opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
    });
    const rounds = f.ledger.listRounds(f.jobId);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.targetRef).toBe(f.deliveredSha);
    await wave.shutdown();
  }, 60_000);

  it('refuses an OWNER HOLD that lands during the awaited review preflight (issue #243 F-H2)', async () => {
    const f = await makeRealWaveFixture('fh2-late-hold');
    const hold = { signal: 'pr-review-trigger', basis: 'pr-review:none' };
    let releasePreflight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let preflightCalls = 0;
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => {
        preflightCalls += 1;
        await gate;
        return { ok: true as const, failures: [] };
      },
    });
    const call = opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
      hold,
    });
    await vi.waitFor(() => expect(preflightCalls).toBe(1));
    // An owner hold lands while the request sits in the awaited preflight.
    f.ledger.recordDecision({
      subject: `job:${f.jobId}`,
      decision: 'hold',
      covers: ['pr-review-trigger'],
      basisFingerprint: 'pr-review:none',
      by: 'owner',
      reason: 'owner hold arrived during the review preflight',
    });
    releasePreflight();
    await expect(call).rejects.toThrow(/covers pr-review-trigger/);
    for (const round of f.ledger.listRounds(f.jobId)) expect(round.status).toBe('aborted');
    expect(f.ledger.latestJobEvent(f.jobId, 'silas.review-triggered')).toBeNull();
    await wave.shutdown();
  }, 60_000);

  it('refuses when the delivered-head CI goes PENDING during the awaited preflight (issue #243 F-M2)', async () => {
    const f = await makeRealWaveFixture('fm2-late-pending');
    let releasePreflight!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let preflightCalls = 0;
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => {
        preflightCalls += 1;
        await gate;
        return { ok: true as const, failures: [] };
      },
    });
    // A green first (the state the planner would have seen).
    f.ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: f.jobId, payload: { sha: f.deliveredSha } });
    const call = opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
    });
    await vi.waitFor(() => expect(preflightCalls).toBe(1));
    // The newest observation flips to pending at the same head mid-air.
    f.ledger.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: f.jobId,
      payload: { sha: f.deliveredSha, ci: { sha: f.deliveredSha, status: 'pending' } },
    });
    releasePreflight();
    await expect(call).rejects.toThrow(/no longer usable green/);
    for (const round of f.ledger.listRounds(f.jobId)) expect(round.status).toBe('aborted');
    expect(f.ledger.latestJobEvent(f.jobId, 'silas.review-triggered')).toBeNull();
    await wave.shutdown();
  }, 60_000);

  it('arms when nothing changes during the awaited preflight (unchanged control)', async () => {
    const f = await makeRealWaveFixture('fm2-unchanged');
    const wave = new WaveRunner({
      ledger: f.ledger,
      worktrees: f.port,
      spawner: vi.fn() as unknown as AgentSpawner,
      reviewArtifactRoot: f.artifacts,
      reviewPreflight: async () => ({ ok: true as const, failures: [] }),
    });
    f.ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: f.jobId, payload: { sha: f.deliveredSha } });
    await opsFor(f, wave).triggerReview({
      jobId: f.jobId,
      ruleId: 'pr-review-trigger',
      targetRef: f.deliveredSha,
      boundDeliveredSha: f.deliveredSha,
    });
    const rounds = f.ledger.listRounds(f.jobId);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]?.targetRef).toBe(f.deliveredSha);
    await wave.shutdown();
  }, 60_000);
});

// ------------------------------------------------------------------
// Audit fix round (issue #243 F-M2/F-M3/F-H2/F-H3/F-H4)
// ------------------------------------------------------------------

describe('F-M2 the newest CI observation governs green-only review eligibility', () => {
  const armReview = async (ledger: FakeLedger) => {
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ prWithoutReview: [prWithoutReviewRow({ jobId: 'job-review' })] }),
      config: enabled({ 'pr-review-trigger': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    return { result, calls };
  };

  it('arms when the newest observation on the delivered head is green (control)', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A, repo: 'mssoka/gru-command' });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(1);
    expect(calls[0]?.method).toBe('triggerReview');
  });

  it('refuses a green that carries NO repository binding (issue #243 M2)', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses a green observed on a DIFFERENT repository (issue #243 M2)', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A, repo: 'other-owner/other-repo' });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses when a NEWER failed observation lands on the same head', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A });
    ledger.record('job-review', 'github.ci-failed', { sha: A });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses when the newer branch-state cursor reports pending on the same head', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A });
    ledger.record('job-review', 'github.branch-state', { sha: A, ci: { sha: A, status: 'pending' } });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('does not fall back to an older green when the NEWEST observation is malformed', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A });
    // A newer malformed signal (no sha) must not fall back to the older green.
    ledger.record('job-review', 'github.ci-failed', { note: 'malformed newest observation' });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses when the newest branch-state carries no usable ci state', async () => {
    const A = 'e'.repeat(40);
    const ledger = new FakeLedger().job('job-review', 'delivered');
    ledger.record('job-review', 'job.delivered', { sha: A });
    ledger.record('job-review', 'github.ci-green', { sha: A });
    ledger.record('job-review', 'github.branch-state', { sha: A, ci: null });
    const { result, calls } = await armReview(ledger);
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('F-M3 the conflict failure cutoff pages the whole durable history', () => {
  it('refuses after two matching failures behind more than one page of unrelated failures', async () => {
    const ledger = new FakeLedger().job('job-conflict', 'working');
    const fingerprint = `pr-conflict:${'b'.repeat(40)}`;
    for (let index = 0; index < 1_000; index += 1) {
      ledger.state.failedDirectives.push({
        jobId: 'job-conflict',
        requestId: `000${String(index).padStart(4, '0')}`,
        payload: JSON.stringify({ blocker_fingerprint: 'pr-conflict:other' }),
      });
    }
    for (const requestId of ['zzzz-match-1', 'zzzz-match-2']) {
      ledger.state.failedDirectives.push({
        jobId: 'job-conflict',
        requestId,
        payload: JSON.stringify({ blocker_fingerprint: fingerprint }),
      });
    }
    const { ops, calls } = fakeOps();
    const result = await runSilasAutopilot({
      digest: digest({ conflictingPrs: [conflictRow()] }),
      config: enabled({ 'pr-conflict-rebase': 'enforce' }),
      ledger: ledger.port,
      ops,
    });
    expect(result.decisions).toBe(0);
    expect(result.refusals).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe('F-H2 the admission boundary re-proves a hold that lands after planning', () => {
  it('refuses a re-brief when its coverage hold lands during the awaited supersession', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-fh2-w', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const hold = { signal: 'verdict-rung-rebrief', basis: 'verdict:round-late' };
    let held = false;
    const wave = waveStub({
      clearLaneForWriter: async () => {
        if (!held) {
          held = true;
          ledger.recordDecision({
            subject: `job:${job.id}`,
            decision: 'hold',
            covers: ['verdict-rung-rebrief'],
            basisFingerprint: 'verdict:round-late',
            by: 'owner',
            reason: 'owner hold arrived during the awaited supersession',
          });
        }
        return undefined;
      },
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave,
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendRebrief({ jobId: job.id, note: 'n', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'round-late', hold });
    await ops.drain();
    expect(held).toBe(true);
    // Proven no-effect refusal: the durable request FAILS by name (never left
    // live for reconcile) and nothing was prompted.
    const [request] = ledger.listPendingDirectives({ jobId: job.id });
    expect(request?.state).toBe('failed');
    expect(request?.failReason).toMatch(/refused before any prompt.*covers verdict-rung-rebrief/);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
  });

  it('refuses a directive when its coverage hold lands during the awaited supersession', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-fh2-d', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const hold = { signal: 'verdict-rung-directive', basis: 'verdict:round-late' };
    let held = false;
    const wave = waveStub({
      clearLaneForWriter: async () => {
        held = true;
        ledger.recordDecision({
          subject: `job:${job.id}`,
          decision: 'hold',
          covers: ['verdict-rung-directive'],
          basisFingerprint: 'verdict:round-late',
          by: 'owner',
          reason: 'owner hold arrived during the awaited supersession',
        });
        return undefined;
      },
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave,
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'round-late', hold });
    await vi.waitFor(() => expect(held).toBe(true));
    await ops.drain();
    expect(ledger.latestJobEvent(job.id, 'silas.directive-sent')).toBeNull();
    expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.state).not.toBe('settled');
  });
});

describe('#368 review admission receipts and the final pull-request binding', () => {
  const A = 'f'.repeat(40);
  const base = (requestReview: SilasAutopilotOpsDeps['wave']['requestReview'], prUrl: string | null = null) => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-368', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.setJobStatus(job.id, 'delivered');
    if (prUrl !== null) ledger.setJobPr(job.id, prUrl);
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: job.id, payload: { sha: A } });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub({ requestReview }),
      registry: {} as never,
      worktrees: { listWorktrees: () => [] } as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    return { ledger, job, ops };
  };

  it('a busy branch defers the review with a durable receipt instead of failing the pass', async () => {
    const { ledger, job, ops } = base(async () => {
      throw new BranchBusyError('gru/job-368', [{ jobId: 'job-other', status: 'working', branch: 'gru/job-368' } as never], 'arm');
    });
    await ops.triggerReview({ jobId: job.id, ruleId: 'pr-review-trigger', targetRef: A, boundDeliveredSha: A });
    const deferred = ledger.latestJobEvent(job.id, 'silas.review-deferred');
    expect(deferred?.payload).toMatchObject({ phase: 'arm', blockers: [expect.objectContaining({ job_id: 'job-other', status: 'working' })] });
    expect(ledger.latestJobEvent(job.id, 'silas.review-triggered')).toBeNull();
  });

  it('a non-Perkins route is recorded as deferred, never as an armed review', async () => {
    const { ledger, job, ops } = base(async () => ({ route: 'bmad-review-fallback', failedLegs: [], skillInstalled: false, clearToMerge: false, run: Promise.resolve() }) as never);
    await ops.triggerReview({ jobId: job.id, ruleId: 'pr-review-trigger', targetRef: A, boundDeliveredSha: A });
    expect(ledger.latestJobEvent(job.id, 'silas.review-deferred')?.payload).toMatchObject({ route: 'bmad-review-fallback' });
    expect(ledger.latestJobEvent(job.id, 'silas.review-triggered')).toBeNull();
  });

  it('the final admission guard binds the CI observation to the job pull request: none or another PR refuses', async () => {
    let guard: (() => void) | undefined;
    const { ledger, job, ops } = base(async (input) => {
      guard = input.finalAdmissionGuard;
      throw new Error('captured');
    }, 'https://github.com/mssoka/gru-command/pull/42');
    await expect(ops.triggerReview({ jobId: job.id, ruleId: 'pr-review-trigger', targetRef: A, boundDeliveredSha: A })).rejects.toThrow('captured');
    expect(guard).toBeDefined();
    ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: job.id, payload: { sha: A } });
    expect(() => guard!()).toThrow(/carries no pull-request binding/);
    ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: job.id, payload: { sha: A, pr: 7 } });
    expect(() => guard!()).toThrow(/belongs to a different pull request/);
    ledger.appendCustomEvent({ kind: 'github.ci-green', jobId: job.id, payload: { sha: A, pr: 42 } });
    expect(() => guard!()).not.toThrow();
  });
});

describe('F-H3 verification ownership is re-proved after the pacing wait', () => {
  it('a directive queued behind pacing never prompts after a verification takes the lane', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-fh3', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.registerAgent({ id: 'min-fh3', role: 'minion', jobId: job.id });
    ledger.setAgentState('min-fh3', 'idle');
    let prompted = 0;
    const lanes = await nativeLanes(job.id, ledger);
    const handle = nativeHandle({
      ...idleHandle('min-fh3'),
      async prompt() {
        prompted += 1;
      },
    }, lanes, job.id);
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'hold the pool' });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      workerGate: gate,
    });
    await ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'round-fh3' });
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
    // The verification takes ownership while the producer waits for its seat.
    ledger.appendCustomEvent({
      kind: 'verification.requested',
      jobId: job.id,
      payload: { scope: 'full', run_id: 'run-fh3', head: 'a'.repeat(40) },
    });
    holder.release();
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(0));
    await ops.drain();
    expect(prompted).toBe(0);
    expect(ledger.latestJobEvent(job.id, 'silas.directive-sent')).toBeNull();
    // #364: the post-wait refusal is before any prompt — a positive no-effect,
    // so the request FAILS by name and never stays live fencing the lane.
    const [request] = ledger.listPendingDirectives({ jobId: job.id });
    expect(request?.state).toBe('failed');
    expect(request?.failReason).toMatch(/^refused before any prompt: .*verification/);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
  });
});

describe('#364 only a named admission refusal fails the request', () => {
  it('a ledger fault while re-proving after the pacing wait keeps the request live for reconciliation', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-364-fault', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.registerAgent({ id: 'min-364', role: 'minion', jobId: job.id });
    ledger.setAgentState('min-364', 'idle');
    let prompted = 0;
    const lanes = await nativeLanes(job.id, ledger);
    const handle = nativeHandle({ ...idleHandle('min-364'), async prompt() { prompted += 1; } }, lanes, job.id);
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'hold the pool' });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      workerGate: gate,
    });
    await ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'round-364' });
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
    // The verification-ownership re-read itself fails after the wait.
    vi.spyOn(ledger, 'hasUnsettledVerificationRun').mockImplementation(() => { throw new Error('ledger read failed'); });
    holder.release();
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(0));
    await ops.drain();
    expect(prompted).toBe(0);
    const [request] = ledger.listPendingDirectives({ jobId: job.id });
    expect(request?.state).not.toBe('failed');
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toHaveLength(1);
  });
});

describe('F-H4 the shutdown producer join settles after disposal releases the handle', () => {
  it('a RUNNING gated re-brief producer is released by disposal before the join settles', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'fh4-rebrief-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-fh4r', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    let entered = false;
    let disposed = false;
    let openPrompt!: () => void;
    const promptGate = new Promise<void>((resolve) => {
      openPrompt = resolve;
    });
    // The running re-brief awaits its prompt directly; only DISPOSING the
    // handle (production: registry.dispose()) rejects it — the stop signal
    // does not reach this open await.
    const handle = nativeHandle({
      ...idleHandle('min-fh4r'),
      async prompt() {
        entered = true;
        await promptGate;
        if (disposed) throw new Error('handle disposed during shutdown');
      },
      async dispose() {
        disposed = true;
        openPrompt();
      },
    }, lanes, job.id);
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {
        getHandle: () => null,
        spawn: async () => handle,
        disposeHandle: async () => {
          await handle.dispose();
        },
      },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendRebrief({
      jobId: job.id,
      note: 'same blocker; try differently',
      ruleId: 'verdict-rung-rebrief',
      sourceRoundId: 'round-fh4',
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    // Production shutdown order: the registry disposal releases the running
    // producer's handle BEFORE the join. No invented grace/ceiling is used.
    await handle.dispose();
    const drained = await ops.drain();
    expect(drained.settled).toBe(true);
    expect(drained.pending).toBe(0);
    // Honest accounting: the PRODUCER settled, but the unresolved request
    // request remains live (ownership retained, never fabricated as ceased).
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 }).length).toBeGreaterThan(0);
  }, 30_000);
});

describe('F-M4 the production composition fails the pass on either half failure', () => {
  const drivePass = async (durableOk: boolean, autopilotOk: boolean) => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-fm4', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    const driver = new SilasDriver({
      slot: {
        ensure: async () => {
          throw new Error('no model wake in this composition test');
        },
        viewFor: () => null,
      } as never,
      ledger: ledger as never,
      worktrees: { listWorktrees: () => [] } as never,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      config: {
        enabled: true,
        sweepIntervalMs: 60_000,
        pollIntervalMs: 0,
        directiveAt: 2,
        rebriefAt: 3,
        escalateAt: 4,
        stallThresholdMs: 1_800_000,
        unchangedRewakeMs: 21_600_000,
        autopilot: { enabled: false, defaultMode: 'dry-run', rules: {} },
      },
      skills: [],
      now: () => 0,
      setInterval: (() => 1) as unknown as typeof setInterval,
      clearInterval: (() => {}) as never,
      onDeterministicPass: composeDeterministicPass(
        async () => ({ ok: durableOk, durable: true }),
        async () => ({ ok: autopilotOk, autopilot: true }),
      ),
    });
    await driver.trigger({ kind: 'job.delivered', jobId: job.id });
    const events = ledger.listEvents({ limit: 500 });
    return {
      failed: events.some((event) => event.kind === 'silas.reconcile-failed'),
      completed: events.some((event) => event.kind === 'silas.reconcile'),
    };
  };

  it('fails the pass when the durable half fails and the autopilot succeeds', async () => {
    const outcome = await drivePass(false, true);
    expect(outcome.failed).toBe(true);
    expect(outcome.completed).toBe(false);
  });

  it('fails the pass when the autopilot half fails and the durable succeeds', async () => {
    const outcome = await drivePass(true, false);
    expect(outcome.failed).toBe(true);
    expect(outcome.completed).toBe(false);
  });

  it('records a completed reconciliation when both halves succeed (control)', async () => {
    const outcome = await drivePass(true, true);
    expect(outcome.failed).toBe(false);
    expect(outcome.completed).toBe(true);
  });
});

describe('F-M1 the real driver does not wake for verdict work an accepted producer owns', () => {
  const driveWakes = async (ledger: LedgerApi, jobId: string): Promise<number> => {
    const prompts: string[] = [];
    const handle = {
      ...idleHandle('silas-fm1'),
      role: 'silas' as const,
      async prompt(text: string) {
        prompts.push(text);
      },
    } satisfies AgentHandle;
    const driver = new SilasDriver({
      slot: { ensure: async () => handle, viewFor: () => null } as never,
      ledger: ledger as never,
      worktrees: { listWorktrees: () => [] } as never,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      config: {
        enabled: true,
        sweepIntervalMs: 60_000,
        pollIntervalMs: 0,
        directiveAt: 2,
        rebriefAt: 3,
        escalateAt: 4,
        stallThresholdMs: 1_800_000,
        unchangedRewakeMs: 21_600_000,
        autopilot: { enabled: false, defaultMode: 'dry-run', rules: {} },
      },
      skills: [],
      now: () => 0,
      setInterval: (() => 1) as unknown as typeof setInterval,
      clearInterval: (() => {}) as never,
    });
    await driver.trigger({ kind: 'job.delivered', jobId });
    return prompts.length;
  };

  const seedVerdictJob = (ledger: LedgerApi, jobId: string): void => {
    ledger.addJob({ id: jobId, repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'b' });
    ledger.setJobStatus(jobId, 'working');
    ledger.setJobStatus(jobId, 'in-review');
    const round = ledger.addRound({ jobId, targetRef: 'a'.repeat(40) });
    ledger.setRoundStatus(round.id, 'live');
    ledger.setRoundVerdict(round.id, 'changes-requested');
  };

  it('a gated LIVE accepted directive suppresses the redundant model wake', async () => {
    const ledger = newRealLedger();
    const jobId = 'job-fm1w';
    seedVerdictJob(ledger, jobId);
    const lanes = await nativeLanes(jobId, ledger);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = nativeHandle({
      ...idleHandle('min-fm1w'),
      async prompt() {
        entered = true;
        await gate;
      },
    }, lanes, jobId);
    ledger.registerAgent({ id: 'min-fm1w', role: 'minion', jobId, sessionFile: handle.sessionFile });
    ledger.setAgentState('min-fm1w', 'idle');
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => handle, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendDirective({ jobId, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'round-x' });
    await vi.waitFor(() => expect(entered).toBe(true));
    // The accepted producer owns the lane: the driver must not buy a turn.
    expect(await driveWakes(ledger, jobId)).toBe(0);
    release();
    await vi.waitFor(() => expect((ledger.getDirective(ledger.listPendingDirectives({ jobId })[0]?.requestId ?? '')?.state ?? '') === 'settled'));
  }, 30_000);

  it('a terminally REFUSED directive still publishes the row (wake control)', async () => {
    const ledger = newRealLedger();
    const jobId = 'job-fm1refuse';
    seedVerdictJob(ledger, jobId);
    const begun = ledger.beginDirectiveIntent({ jobId, directive: 'x', holder: 'silas-ops' });
    ledger.failDirective({ requestId: begun.record.requestId, reason: 'fixture no-effect refusal' });
    expect(await driveWakes(ledger, jobId)).toBe(1);
  }, 30_000);

  it('a gated LIVE accepted re-brief suppresses the redundant model wake', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'fm1-rebrief-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const jobId = 'job-fm1rebrief';
    seedVerdictJob(ledger, jobId);
    await lanes.createJobWorktree({ repoPath: repo.path, jobId });
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = nativeHandle({
      ...idleHandle('min-fm1rebrief'),
      async prompt() {
        entered = true;
        await gate;
      },
    }, lanes, jobId);
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: { getHandle: () => null, spawn: async () => handle, disposeHandle: async () => {} },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await ops.sendRebrief({ jobId, note: 'same blocker; try differently', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'round-x' });
    await vi.waitFor(() => expect(entered).toBe(true));
    expect(await driveWakes(ledger, jobId)).toBe(0);
    release();
    await vi.waitFor(() => expect(ledger.listPendingDirectives({ jobId, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toHaveLength(0));
  }, 30_000);
});

describe('F-H3 verification ownership re-proved at the fresh-spawn and re-brief boundaries', () => {
  it('a FRESH-spawn directive never spawns after verification takes the lane during the pacing wait', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'fh3-fresh-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-fh3-fresh', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    let spawns = 0;
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'hold the pool' });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {
        getHandle: () => null,
        spawn: async () => {
          spawns += 1;
          throw new Error('must not spawn after verification took the lane');
        },
        disposeHandle: async () => {},
      },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      workerGate: gate,
    });
    await ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' });
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
    ledger.appendCustomEvent({
      kind: 'verification.requested',
      jobId: job.id,
      payload: { scope: 'full', run_id: 'run-fh3-fresh', head: 'a'.repeat(40) },
    });
    holder.release();
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(0));
    await ops.drain();
    expect(spawns).toBe(0);
    expect(ledger.latestJobEvent(job.id, 'silas.directive-sent')).toBeNull();
  }, 30_000);

  it('a re-brief never spawns after verification takes the lane during the pacing wait', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'fh3-rebrief-lanes-'));
    dirs.push(laneRoot);
    const ledger = newRealLedger();
    const lanes = new InMemoryWorktreePort(laneRoot, ledger);
    const job = ledger.addJob({ id: 'job-fh3-rebrief', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    await lanes.createJobWorktree({ repoPath: repo.path, jobId: job.id });
    let spawns = 0;
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'hold the pool' });
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave: waveStub(),
      registry: {
        getHandle: () => null,
        spawn: async () => {
          spawns += 1;
          throw new Error('must not spawn after verification took the lane');
        },
        disposeHandle: async () => {},
      },
      worktrees: lanes,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
      workerGate: gate,
    });
    await ops.sendRebrief({ jobId: job.id, note: 'n', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'r' });
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
    ledger.appendCustomEvent({
      kind: 'verification.requested',
      jobId: job.id,
      payload: { scope: 'full', run_id: 'run-fh3-rebrief', head: 'a'.repeat(40) },
    });
    holder.release();
    await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(0));
    await ops.drain();
    expect(spawns).toBe(0);
    // The refusal closes the durable markers: a pending marker would wedge the
    // lane and a boot reconcile would re-deliver a re-brief the pass refused.
    expect(ledger.listPendingRebriefs({ jobId: job.id })).toEqual([]);
  }, 30_000);
});

describe('enforce-mode writer admission gaps (PR349 independent review)', () => {
  const retireWithOpenHold = (ledger: LedgerApi, jobId: string): string => {
    const begun = ledger.beginDirectiveIntent({ jobId, directive: 'earlier', holder: 'silas-ops' });
    const { db } = ledger as unknown as { readonly db: import('node:sqlite').DatabaseSync };
    db.prepare("UPDATE pending_directives SET state = 'retired', hold_released_by = NULL WHERE request_id = ?").run(begun.record.requestId);
    expect(ledger.hasOpenDirectiveRecoveryHold(jobId)).toBe(true);
    return begun.record.requestId;
  };
  const opsFor = (ledger: LedgerApi, wave = waveStub()) =>
    createSilasAutopilotOps({
      ...nativeSeams,
      ledger,
      wave,
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });

  it('#680 M1 a directive or re-brief on a policy-stopped lane is refused by name before any request; the lane escalates once per stop', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-policy-ops', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    ledger.registerAgent({ id: 'minion-policy-ops', role: 'minion', jobId: job.id });
    const stop = ledger.appendCustomEvent({ kind: 'supervision.escalated', agentId: 'minion-policy-ops', jobId: job.id,
      payload: { class: 'provider_policy_refusal', restarts: 0, slot: null } });
    const posted: { kind: string; routing: string; detail?: string | null; agentId?: string | null }[] = [];
    let cleared = 0;
    const ops = createSilasAutopilotOps({
      ...nativeSeams,
      notifications: { postIncident: (input: { kind: string; routing: string; detail?: string | null; agentId?: string | null }) => { posted.push(input); return undefined; } },
      ledger,
      wave: waveStub({ clearLaneForWriter: async () => { cleared += 1; return undefined; } }),
      registry: {} as never,
      worktrees: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) },
      gh: { listPullsForHead: async () => [] },
      resolveRemote: () => null,
    });
    await expect(ops.sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' }))
      .rejects.toBeInstanceOf(ProviderPolicyStoppedError);
    await expect(ops.sendRebrief({ jobId: job.id, note: 'n', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'r' }))
      .rejects.toThrow(`409 provider_policy_stopped: job "${job.id}" is under provider policy stop ${String(stop.seq)}`);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
    expect(cleared).toBe(0);
    for (let pass = 0; pass < 3; pass += 1) {
      ops.escalatePolicyStoppedLane({ jobId: job.id, agentId: 'minion-policy-ops', stopSeq: stop.seq, ruleId: 'verdict-rung-directive' });
    }
    expect(posted).toEqual([expect.objectContaining({ kind: `silas.autopilot-policy-stopped-lane.${job.id}.${String(stop.seq)}`,
      routing: 'action-required', agentId: 'minion-policy-ops', detail: expect.stringContaining('Bin the job and dispatch fresh work.') })]);
    expect(ledger.listJobEventsByKinds(job.id, ['silas.autopilot-policy-stopped-lane'])).toHaveLength(1);
  });

  it('a directive refuses (and releases NOTHING) when a recovery hold landed after planning', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-rh-d', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    retireWithOpenHold(ledger, job.id);
    await expect(
      opsFor(ledger).sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' }),
    ).rejects.toThrow(/directive-recovery hold/);
    expect(ledger.hasOpenDirectiveRecoveryHold(job.id)).toBe(true);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
  });

  it('a re-brief refuses (and releases NOTHING) when a recovery hold landed after planning', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-rh-r', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    retireWithOpenHold(ledger, job.id);
    await expect(
      opsFor(ledger).sendRebrief({ jobId: job.id, note: 'n', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'r' }),
    ).rejects.toThrow(/directive-recovery hold/);
    expect(ledger.hasOpenDirectiveRecoveryHold(job.id)).toBe(true);
    expect(ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES, limit: 5 })).toEqual([]);
  });

  it('a re-brief whose request is refused by the ledger supersedes NO review', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-rb-order', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    // A different live writer request: beginRebriefIntent refuses by name.
    ledger.beginDirectiveIntent({ jobId: job.id, directive: 'live', holder: 'silas-ops' });
    let cleared = 0;
    const ops = opsFor(ledger, waveStub({ clearLaneForWriter: async () => { cleared += 1; return undefined; } }));
    await expect(
      ops.sendRebrief({ jobId: job.id, note: 'n', ruleId: 'verdict-rung-rebrief', sourceRoundId: 'r' }),
    ).rejects.toThrow(/already live/);
    expect(cleared).toBe(0);
  });

  it('a directive whose verification took the lane during supersession FAILS by name, not reconcile', async () => {
    const ledger = newRealLedger();
    const job = ledger.addJob({ id: 'job-c-fail', repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'x' });
    ledger.setJobStatus(job.id, 'working');
    const wave = waveStub({
      clearLaneForWriter: async () => {
        ledger.appendCustomEvent({ kind: 'verification.requested', jobId: job.id, payload: { scope: 'full', run_id: 'run-c', head: 'a'.repeat(40) } });
        return undefined;
      },
    });
    await opsFor(ledger, wave).sendDirective({ jobId: job.id, directive: 'x', ruleId: 'verdict-rung-directive', sourceRoundId: 'r' });
    await vi.waitFor(() => expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.state).toBe('failed'));
    expect(ledger.listPendingDirectives({ jobId: job.id })[0]?.failReason).toMatch(/refused before any prompt.*verification/);
  });
});

// ------------------------------------------------------------------
// sweep-ack never repeats a release it cannot finish (#643)
// ------------------------------------------------------------------

describe('sweep-ack leaves a release it cannot finish alone (#643)', () => {
  /** An owner's own opt-in: the only way sweep-ack is enforced. */
  const enforced = enabled({ 'sweep-ack': 'enforce' });
  const passOnce = (hook: ReturnType<typeof createSilasAutopilotHook>) => hook({ trigger: 'sweep', wakeInFlight: false });
  const leftAlone = { ok: true, autopilot: { decisions: 0, enforced: 0, refusals: 1, failures: 0 } };

  /** A finished job's real lane with one untracked file and, while
   * `live.on`, one process rooted in it that is not the lane's own; the
   * paused-sweep card is wired as main.ts wires it. */
  const pausableLane = async () => {
    const repo = makeFixtureRepo('autopilot-paused');
    repos.push(repo);
    attachBareOrigin(repo);
    repo.git(['push', '--quiet', 'origin', 'main']);
    const root = mkdtempSync(join(tmpdir(), 'autopilot-paused-'));
    dirs.push(root);
    const bus = new EventBus({});
    const ledger = new LedgerApi(new LedgerDb(join(root, 'data')).handle, { bus });
    const notifications = new NotificationCenter({ ledger, bus });
    const preserveRoot = join(root, 'preserves');
    const live = { on: true };
    const worktrees = new WorktreeManager({
      ledger, root: join(root, 'lanes'), preserveRoot, setupTimeoutMs: 30_000, killGraceMs: 25,
      enumerateProcesses: (lanePath): readonly TreeProcess[] =>
        live.on ? [{ pid: 999_999, command: `node ${lanePath}/dev-server.js`, evidence: 'argv' }] : [],
      onSweepPaused: ({ worktree, pauseId, details }) => {
        postSweepPausedCard({ ledger, notifications }, { worktree, pauseId, details });
      },
    });
    ledger.addJob({ id: 'job-paused', repo: 'autopilot-paused', title: 't', briefing: 'b', deliverable: 'review' });
    ledger.setJobStatus('job-paused', 'working');
    const lane = await worktrees.createJobWorktree({ repoPath: repo.path, jobId: 'job-paused' });
    writeFileSync(join(lane.path, 'notes.md'), 'an untracked deliverable\n');
    ledger.setJobStatus('job-paused', 'done');
    const real = createSilasAutopilotOps({
      ...nativeSeams, ledger, worktrees, wave: waveStub(), registry: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: async () => [] }, resolveRemote: () => null,
    });
    const asked: string[] = [];
    const ops: SilasAutopilotOps = {
      ...real,
      releaseLane: async (input) => {
        asked.push(input.jobId);
        await real.releaseLane(input);
      },
    };
    const clock = { now: 1_750_000_000_000 };
    /** One service lifetime's hook: a second one is a restart. */
    const service = () => createSilasAutopilotHook({
      ledger, config: enforced, ops, now: () => clock.now,
      digest: (trigger) => computeSilasDigest({
        ledger, worktrees, blockersForRound: consolidatedBlockersFor(ledger), config: DEFAULT_SILAS_CONFIG, trigger,
      }),
    });
    const count = (kind: string) => ledger.listEvents({ limit: 500 }).filter((event) => event.kind === kind).length;
    const cards = () => ledger.listNotifications({ limit: 100 }).filter((row) => row.kind.startsWith(SWEEP_PAUSED_KIND_PREFIX));
    return { ledger, worktrees, lane, preserveRoot, live, asked, clock, service, count, cards };
  };

  it('a paused release is asked once: one pause, one preserve copy and one card across three passes', async () => {
    const rig = await pausableLane();
    const hook = rig.service();
    expect(await passOnce(hook)).toMatchObject({ ok: false, autopilot: { failures: 1 } });
    expect(rig.worktrees.getWorktree(rig.lane.id)?.status).toBe('paused');
    expect(await passOnce(hook)).toMatchObject(leftAlone);
    expect(await passOnce(hook)).toMatchObject(leftAlone);
    const once = (): void => {
      expect(rig.count('worktree.paused')).toBe(1);
      expect(rig.count('worktree.preserved')).toBe(1);
      expect(existsSync(join(rig.preserveRoot, rig.lane.id))).toBe(true);
      expect(readdirSync(join(rig.preserveRoot, rig.lane.id))).toHaveLength(1);
      expect(rig.cards()).toHaveLength(1);
    };
    once();
    // Past the failed-release wait, and in a restarted service: the pause
    // itself still holds the lane.
    rig.clock.now += 2 * RELEASE_RETRY_MS;
    expect(await passOnce(hook)).toMatchObject(leftAlone);
    expect(await passOnce(rig.service())).toMatchObject(leftAlone);
    once();
    expect(rig.asked).toHaveLength(1);
  });

  it('a release that threw is not asked again until its job has news or an hour passes, and fails one pass only', async () => {
    const ledger = new FakeLedger().job('job-release', 'done');
    let fails = true;
    const { ops, calls } = fakeOps({
      releaseLane: async () => {
        if (fails) throw new Error('the lane has an unfinished merge');
      },
    });
    let clock = 1_750_000_000_000;
    const hook = createSilasAutopilotHook({
      ledger: ledger.port, config: enforced, ops, now: () => clock,
      digest: async () => digest({ releaseEligible: [releaseRow()] }),
    });
    /** One pass: whether it was reported failed, and the calls so far. */
    const pass = async (): Promise<readonly [boolean, number]> => {
      const result = await passOnce(hook) as { ok: boolean };
      return [!result.ok, calls.length];
    };
    expect(await pass()).toEqual([true, 1]);
    expect(await pass()).toEqual([false, 1]);
    expect(await pass()).toEqual([false, 1]);
    ledger.record('job-release', 'job.note', {});
    expect(await pass()).toEqual([false, 1]);
    ledger.record('job-release', 'job.delivered', {});
    expect(await pass()).toEqual([true, 2]);
    expect(await pass()).toEqual([false, 2]);
    clock += RELEASE_RETRY_MS - 1;
    expect(await pass()).toEqual([false, 2]);
    clock += 1;
    fails = false;
    expect(await pass()).toEqual([false, 3]);
    // A release that worked leaves nothing waiting.
    expect(await pass()).toEqual([false, 4]);
  });

  it('a paused lane is planned again once the owner has answered its card, or once it is no longer paused', async () => {
    const rig = await pausableLane();
    const hook = rig.service();
    const passAfterTheWait = async (): Promise<number> => {
      rig.clock.now += RELEASE_RETRY_MS;
      await passOnce(hook);
      return rig.asked.length;
    };
    await passOnce(hook);
    expect(rig.asked).toHaveLength(1);
    // Unanswered, the card holds the lane however long it waits.
    expect(await passAfterTheWait()).toBe(1);
    const [card] = rig.cards();
    expect(rig.ledger.recordNotificationDecision(card!.id, STOP_AND_SWEEP_OPTION, 'owner')?.decidedOption).toBe(STOP_AND_SWEEP_OPTION);
    // No follower runs here, so the answer waits and the lane stays paused:
    // it is asked again, pauses again, and the new card holds it.
    expect(await passAfterTheWait()).toBe(2);
    expect(rig.count('worktree.paused')).toBe(2);
    expect(await passAfterTheWait()).toBe(2);
    // A lane no longer paused is planned like any other.
    rig.live.on = false;
    rig.ledger.setWorktreeStatus(rig.lane.id, 'active');
    expect(await passAfterTheWait()).toBe(3);
    expect(rig.worktrees.getWorktree(rig.lane.id)?.status).toBe('swept');
    expect(rig.ledger.latestJobEvent('job-paused', 'silas.lane-released')).not.toBeNull();
  });
});

// ------------------------------------------------------------------
// The autopilot ships on and enforcing (owner ruling 2026-11-29, #643)
// ------------------------------------------------------------------

describe('the autopilot ships on and enforcing, as an opt-out (#643)', () => {
  const passOnce = (hook: ReturnType<typeof createSilasAutopilotHook>) => hook({ trigger: 'sweep', wakeInFlight: false });
  /** All eight enforcing: verification repair ships off, so it needs its entry. */
  const enforceAll = enabled({ 'verification-repair': 'enforce' }, 'enforce');
  const count = (ledger: LedgerApi, kind: string): number =>
    ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === kind).length;

  /** What a config file with this text loads. */
  const autopilotUnder = (toml: string): SilasAutopilotConfig => {
    const home = mkdtempSync(join(tmpdir(), 'autopilot-defaults-'));
    dirs.push(home);
    writeFileSync(join(home, 'config.toml'), toml, 'utf-8');
    return loadConfig({ GRU_COMMAND_HOME: home }, home).silas.autopilot;
  };
  /** One pass, under the config this text loads, over a finished lane, a
   * conflicting PR and a failed verification. */
  const passUnder = async (toml: string) => {
    const ledger = new FakeLedger()
      .job('job-release', 'done').job('job-conflict', 'delivered').job('job-verify', 'delivered');
    const { ops, calls } = fakeOps();
    await passOnce(createSilasAutopilotHook({
      ledger: ledger.port, config: autopilotUnder(toml), ops,
      digest: async () => digest({
        releaseEligible: [releaseRow()], conflictingPrs: [conflictRow()], verificationFailures: [verificationRow()],
      }),
    }));
    return {
      called: calls.map((call) => call.method).sort(),
      recorded: ledger.decisions().map((event) => `${String(event.payload['rule_id'])}:${String(event.payload['mode'])}`).sort(),
    };
  };
  /** What the three rows get when no entry names a family: the failed
   * verification is neither recorded nor called. */
  const byDefault = {
    called: ['releaseLane', 'sendDirective'],
    recorded: ['pr-conflict-rebase:enforce', 'sweep-ack:enforce'],
  };

  it('an explicit enabled = false runs nothing, where an empty table enforces what ships on', async () => {
    expect(await passUnder('[silas.autopilot]\n')).toEqual(byDefault);
    expect(await passUnder('[silas.autopilot]\nenabled = false\n')).toEqual({ called: [], recorded: [] });
  });

  it('an explicit default_mode = "dry-run" records each decision and performs nothing', async () => {
    expect(await passUnder('[silas.autopilot]\ndefault_mode = "dry-run"\n')).toEqual({
      called: [], recorded: ['pr-conflict-rebase:dry-run', 'sweep-ack:dry-run'],
    });
  });

  it('a per-family "off" beats the default mode and leaves every other family as it was', async () => {
    expect(await passUnder('[silas.autopilot.rules]\nsweep-ack = "off"\n')).toEqual({
      called: ['sendDirective'], recorded: ['pr-conflict-rebase:enforce'],
    });
  });

  it('with no table seven families enforce and verification repair neither records nor calls, even under an explicit default_mode = "enforce"', async () => {
    const seven = Object.fromEntries(SILAS_AUTOPILOT_RULE_IDS.map(
      (ruleId) => [ruleId, ruleId === 'verification-repair' ? 'off' : 'enforce'],
    ));
    expect(Object.values(seven).filter((mode) => mode === 'enforce')).toHaveLength(7);
    for (const toml of ['', '[silas.autopilot]\ndefault_mode = "enforce"\n']) {
      const config = autopilotUnder(toml);
      expect(Object.fromEntries(SILAS_AUTOPILOT_RULE_IDS.map((ruleId) => [ruleId, autopilotRuleMode(config, ruleId)])))
        .toEqual(seven);
      expect(await passUnder(toml)).toEqual(byDefault);
    }
  });

  it('verification repair runs only as its own entry says: "enforce" calls it, "dry-run" records it and calls nothing', async () => {
    expect(await passUnder('[silas.autopilot]\ndefault_mode = "dry-run"\n')).toEqual({
      called: [], recorded: ['pr-conflict-rebase:dry-run', 'sweep-ack:dry-run'],
    });
    expect(await passUnder('[silas.autopilot.rules]\nverification-repair = "enforce"\n')).toEqual({
      called: ['releaseLane', 'sendDirective', 'sendDirective'],
      recorded: ['pr-conflict-rebase:enforce', 'sweep-ack:enforce', 'verification-repair:enforce'],
    });
    expect(await passUnder('[silas.autopilot]\ndefault_mode = "dry-run"\n[silas.autopilot.rules]\nverification-repair = "enforce"\n')).toEqual({
      called: ['sendDirective'],
      recorded: ['pr-conflict-rebase:dry-run', 'sweep-ack:dry-run', 'verification-repair:enforce'],
    });
    expect(await passUnder('[silas.autopilot.rules]\nverification-repair = "dry-run"\n')).toEqual({
      called: ['releaseLane', 'sendDirective'],
      recorded: ['pr-conflict-rebase:enforce', 'sweep-ack:enforce', 'verification-repair:dry-run'],
    });
  });

  it('over three passes of an unchanged row each family calls again only while a call returns, and stops when its work cannot finish', async () => {
    const sha = 'a'.repeat(40);
    type Stuck = (ledger: FakeLedger) => Partial<SilasAutopilotOps>;
    /** The review is deferred: the real binding records it and says so. */
    const deferredReview: Stuck = (ledger) => ({
      triggerReview: (async ({ jobId }: { jobId: string }) => {
        ledger.record(jobId, 'silas.review-deferred', {});
        return 'deferred';
      }) as unknown as SilasAutopilotOps['triggerReview'],
    });
    /** The accepted request ends `failed` after the call returned. */
    const fail = (ledger: FakeLedger, jobId: string, payload: Record<string, unknown>): void => {
      const requestId = `request-${String(ledger.state.failedDirectives.length + 1)}`;
      ledger.state.failedDirectives.push({ jobId, requestId, payload: JSON.stringify(payload), updatedAt: new Date().toISOString() });
      ledger.record(jobId, 'silas.directive-failed', { request_id: requestId });
    };
    const failedDirective: Stuck = (ledger) => ({
      sendDirective: async ({ jobId, blockerFingerprint }) => fail(ledger, jobId, { blocker_fingerprint: blockerFingerprint ?? null }),
    });
    const throws = (method: 'releaseLane' | 'registerPr'): Stuck => () => ({
      [method]: async () => {
        throw new Error(`${method} cannot finish`);
      },
    });
    const families: readonly {
      readonly ruleId: (typeof SILAS_AUTOPILOT_RULE_IDS)[number];
      readonly method: keyof SilasAutopilotOps;
      readonly ledger: () => FakeLedger;
      readonly rows: Partial<SilasOpsDigest>;
      readonly stuck: Stuck;
      /** Calls over three passes, and what the stuck op left behind. */
      readonly stuckOwes: { readonly calls: number; readonly left: number };
    }[] = [
      {
        ruleId: 'clean-abort-service-restart', method: 'triggerReview',
        ledger: () => {
          const ledger = new FakeLedger().job('job-review', 'delivered').round('round-abort', 'job-review', sha);
          ledger.record('job-review', 'job.delivered', { sha });
          return ledger;
        },
        rows: { prWithoutReview: [prWithoutReviewRow({ cleanAbort: { roundId: 'round-abort', ruleId: 'clean-abort-service-restart' } })] },
        stuck: deferredReview, stuckOwes: { calls: 1, left: 1 },
      },
      {
        ruleId: 'verdict-rung-directive', method: 'sendDirective',
        ledger: () => new FakeLedger().job('job-verdict', 'in-review'),
        rows: { verdictsAwaitingDirective: [verdictRow()] },
        stuck: failedDirective, stuckOwes: { calls: 1, left: 1 },
      },
      {
        ruleId: 'verdict-rung-rebrief', method: 'sendRebrief',
        ledger: () => new FakeLedger().job('job-verdict', 'in-review'),
        rows: { verdictsAwaitingDirective: [verdictRow({ recurringBlockers: [blocker({ advice: 'rebrief' })] })] },
        stuck: (ledger) => ({
          sendRebrief: async ({ jobId, sourceRoundId }) =>
            fail(ledger, jobId, { request_kind: 'rebrief', source_round_id: sourceRoundId, blocker_fingerprint: null }),
        }),
        stuckOwes: { calls: 1, left: 1 },
      },
      {
        ruleId: 'verification-repair', method: 'sendDirective',
        ledger: () => new FakeLedger().job('job-verify', 'delivered'),
        rows: { verificationFailures: [verificationRow()] },
        stuck: failedDirective, stuckOwes: { calls: 1, left: 1 },
      },
      {
        // Its own cutoff, as before: two failed requests per head, then LLM Silas.
        ruleId: 'pr-conflict-rebase', method: 'sendDirective',
        ledger: () => new FakeLedger().job('job-conflict', 'delivered'),
        rows: { conflictingPrs: [conflictRow()] },
        stuck: failedDirective, stuckOwes: { calls: 2, left: 2 },
      },
      {
        ruleId: 'sweep-ack', method: 'releaseLane',
        ledger: () => new FakeLedger().job('job-release', 'done'),
        rows: { releaseEligible: [releaseRow()] },
        stuck: throws('releaseLane'), stuckOwes: { calls: 1, left: 0 },
      },
      {
        ruleId: 'delivered-pr-register', method: 'registerPr',
        ledger: () => new FakeLedger().job('job-delivered', 'delivered'),
        rows: { deliveredWithoutPr: [deliveredRow()] },
        stuck: throws('registerPr'), stuckOwes: { calls: 1, left: 0 },
      },
      {
        ruleId: 'pr-review-trigger', method: 'triggerReview',
        ledger: () => {
          const ledger = new FakeLedger().job('job-review', 'delivered', 'https://github.com/mssoka/gru-command/pull/7');
          ledger.record('job-review', 'job.delivered', { sha });
          ledger.record('job-review', 'github.ci-green', { sha, repo: 'mssoka/gru-command', pr: 7 });
          return ledger;
        },
        rows: { prWithoutReview: [prWithoutReviewRow()] },
        stuck: deferredReview, stuckOwes: { calls: 1, left: 1 },
      },
    ];
    // Every family the autopilot has, and only those.
    expect(families.map((family) => family.ruleId).sort()).toEqual([...SILAS_AUTOPILOT_RULE_IDS].sort());
    for (const family of families) {
      const threePasses = async (stuck: Stuck | null) => {
        const ledger = family.ledger();
        const before = ledger.state.events.length;
        const overrides: Partial<SilasAutopilotOps> = {
          listOpenPrsForHead: async () => ({ kind: 'found', pulls: [{ number: 7, url: 'https://github.com/mssoka/gru-command/pull/7' }] }),
          ...(stuck === null ? {} : stuck(ledger)),
        };
        const { ops, calls } = fakeOps(overrides);
        const hook = createSilasAutopilotHook({ ledger: ledger.port, config: enforceAll, ops, digest: async () => digest(family.rows) });
        for (let pass = 0; pass < 3; pass += 1) await passOnce(hook);
        const added = ledger.state.events.slice(before);
        return {
          calls: calls.filter((call) => call.method === family.method).length,
          decisions: added.filter((event) => event.kind === AUTOPILOT_DECISION_EVENT).length,
          left: added.filter((event) => event.kind !== AUTOPILOT_DECISION_EVENT).length,
        };
      };
      // A call that returns is made again while the row stands: the real op
      // must make the repeat harmless, or retire the row.
      expect({ family: family.ruleId, ...await threePasses(null) })
        .toEqual({ family: family.ruleId, calls: 3, decisions: 1, left: 0 });
      expect({ family: family.ruleId, ...await threePasses(family.stuck) })
        .toEqual({ family: family.ruleId, decisions: 1, ...family.stuckOwes });
    }
  });

  it('two failed scopes of one job wait separately: neither is sent again on the next passes', async () => {
    const ledger = new FakeLedger().job('job-verify', 'delivered');
    const { ops, calls } = fakeOps({
      sendDirective: async () => {
        throw new Error('a live review owns this lane');
      },
    });
    const hook = createSilasAutopilotHook({
      ledger: ledger.port, config: enabled({ 'verification-repair': 'enforce' }), ops,
      digest: async () => digest({
        verificationFailures: [verificationRow({ scope: 'unit', runId: 'run-1' }), verificationRow({ scope: 'lint', runId: 'run-2' })],
      }),
    });
    for (let pass = 0; pass < 3; pass += 1) await passOnce(hook);
    expect(calls).toHaveLength(2);
  });

  it('a call that finishes leaves nothing waiting for its row', async () => {
    const ledger = new FakeLedger().job('job-verify', 'delivered');
    let fails = true;
    const { ops, calls } = fakeOps({
      sendDirective: async () => {
        if (fails) throw new Error('a live review owns this lane');
      },
    });
    let runId = 'run-9';
    const hook = createSilasAutopilotHook({
      ledger: ledger.port, config: enabled({ 'verification-repair': 'enforce' }), ops,
      digest: async () => digest({ verificationFailures: [verificationRow({ runId })] }),
    });
    await passOnce(hook);
    runId = 'run-10';
    fails = false;
    await passOnce(hook);
    expect(calls).toHaveLength(2);
    // The earlier call is not remembered once its row's call has finished.
    runId = 'run-9';
    await passOnce(hook);
    expect(calls).toHaveLength(3);
  });

  it('a call that threw does not hold back a different call for the same job', async () => {
    const ledger = new FakeLedger().job('job-verify', 'delivered');
    const { ops, calls } = fakeOps({
      sendDirective: async () => {
        throw new Error('a live review owns this lane');
      },
    });
    let runId = 'run-9';
    const hook = createSilasAutopilotHook({
      ledger: ledger.port, config: enforceAll, ops,
      digest: async () => digest({ verificationFailures: [verificationRow({ runId })] }),
    });
    await passOnce(hook);
    await passOnce(hook);
    expect(calls).toHaveLength(1);
    // A new failed run is a new repair: it does not wait out the old one.
    runId = 'run-10';
    await passOnce(hook);
    expect(calls).toHaveLength(2);
  });

  it('a directive or re-brief that ends failed is sent again only after job news or an hour, on the real ledger', async () => {
    for (const family of [
      { requestKind: 'directive', recurrence: {} },
      { requestKind: 'rebrief', recurrence: { directiveAt: 0, rebriefAt: 1 } },
    ] as const) {
      const jobId = `job-failed-${family.requestKind}`;
      const ledger = newRealLedger();
      ledger.addJob({ id: jobId, repo: 'gru-command', title: 't', baseBranch: 'main', briefing: 'b' });
      ledger.setJobStatus(jobId, 'working');
      const lanes = await nativeLanes(jobId, ledger);
      ledger.setJobStatus(jobId, 'in-review');
      const round = ledger.addRound({ jobId, targetRef: 'a'.repeat(40) });
      ledger.setRoundStatus(round.id, 'live');
      ledger.setRoundStatus(round.id, 'verdict-posted');
      ledger.setRoundVerdict(round.id, 'changes-requested');
      ledger.appendCustomEvent({ kind: 'round.verdict', jobId, roundId: round.id, payload: { verdict: 'changes-requested' } });
      const ops = createSilasAutopilotOps({
        ...nativeSeams, ledger, worktrees: lanes, registry: {} as never,
        wave: waveStub({
          // The refusal every pass would meet: the review's stop is unproven.
          clearLaneForWriter: async () => {
            throw new ReviewSupersessionUnconfirmedError(jobId, 'stop not proven');
          },
        }),
        dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: async () => [] }, resolveRemote: () => null,
      });
      const clock = { ahead: 0 };
      const hook = createSilasAutopilotHook({
        ledger, config: enforceAll, ops, now: () => Date.now() + clock.ahead,
        digest: (trigger) => computeSilasDigest({
          ledger, worktrees: lanes, config: { ...DEFAULT_SILAS_CONFIG, ...family.recurrence }, trigger,
          blockersForRound: async () => ({ note: null, blockers: [{ category: 'correctness', title: 'broken', location: 'src/a.ts:1', recommendedFix: 'fix it' }] }),
        }),
      });
      const requests = async (): Promise<readonly string[]> => {
        await passOnce(hook);
        await ops.drain();
        return ledger.listPendingDirectives({ jobId }).map((record) => `${record.requestKind}:${record.state}`);
      };
      const one = [`${family.requestKind}:failed`];
      expect(await requests()).toEqual(one);
      expect(await requests()).toEqual(one);
      expect(await requests()).toEqual(one);
      clock.ahead = RELEASE_RETRY_MS;
      expect(await requests()).toEqual([...one, ...one]);
    }
  }, 60_000);

  /** A delivered implementation lane over real git, its PR green on the
   * delivered head, with a real WaveRunner behind the autopilot. */
  const reviewRig = async (jobId: string, preflightOk: boolean) => {
    const repo = makeFixtureRepo(jobId);
    repos.push(repo);
    repo.git(['checkout', '-b', 'feature/green']);
    const sha = repo.commitFile('src/a.ts', 'export const a = 1;\n');
    const portRoot = mkdtempSync(join(tmpdir(), 'autopilot-green-port-'));
    const artifacts = mkdtempSync(join(tmpdir(), 'autopilot-green-art-'));
    dirs.push(portRoot, artifacts);
    const ledger = newRealLedger();
    const lanes = new GitReviewPort(portRoot, 'feature/green', sha, ledger);
    ledger.addJob({ id: jobId, repo: 'fixture', title: jobId, baseBranch: 'main', briefing: 'review this' });
    await lanes.createJobWorktree({ repoPath: repo.path, jobId });
    ledger.setJobStatus(jobId, 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId, payload: { sha } });
    ledger.setJobPr(jobId, 'https://github.com/o/fixture/pull/1');
    ledger.appendCustomEvent({ kind: 'github.ci-green', jobId, payload: { sha, repo: 'o/fixture', pr: 1 } });
    const escalate = vi.fn();
    const wave = new WaveRunner({
      ledger, worktrees: lanes, spawner: vi.fn() as unknown as AgentSpawner, reviewArtifactRoot: artifacts, escalate,
      reviewPreflight: async () => preflightOk
        ? { ok: true as const, failures: [] }
        : { ok: false as const, failures: [preflightFailure('review-policy', 'disabled')] },
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger, worktrees: lanes, registry: {} as never, wave,
      dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: async () => [] }, resolveRemote: () => null,
    });
    /** Two hours on, so a delay on any digest row has passed. */
    const later = (): number => Date.now() + 2 * 3_600_000;
    const digestFor = (trigger: string) => computeSilasDigest({
      ledger, worktrees: lanes, blockersForRound: consolidatedBlockersFor(ledger), config: DEFAULT_SILAS_CONFIG, trigger, now: later,
    });
    return { repo, ledger, lanes, wave, ops, escalate, digestFor, later };
  };

  it('a deferred review is not requested again on the next passes: a busy branch and an unavailable gate, on the real wave', async () => {
    for (const cause of ['busy-branch', 'unavailable-gate'] as const) {
      const rig = await reviewRig(`job-${cause}`, cause !== 'unavailable-gate');
      if (cause === 'busy-branch') {
        rig.ledger.addJob({ id: 'job-other-writer', repo: 'fixture', title: 'o', baseBranch: 'main', briefing: 'x' });
        await rig.lanes.createJobWorktree({ repoPath: rig.repo.path, jobId: 'job-other-writer' });
        rig.ledger.setJobStatus('job-other-writer', 'working');
      }
      const clock = { ahead: 0 };
      const hook = createSilasAutopilotHook({
        ledger: rig.ledger, config: enforceAll, ops: rig.ops, now: () => Date.now() + clock.ahead, digest: rig.digestFor,
      });
      const left = () => ({
        deferred: count(rig.ledger, 'silas.review-deferred'),
        busyRefusals: count(rig.ledger, 'branch-idle.refused'),
        fallbackRecords: count(rig.ledger, 'job.fallback-review'),
        escalations: rig.escalate.mock.calls.length,
      });
      const once = cause === 'busy-branch'
        ? { deferred: 1, busyRefusals: 1, fallbackRecords: 0, escalations: 0 }
        : { deferred: 1, busyRefusals: 0, fallbackRecords: 1, escalations: 1 };
      for (let pass = 0; pass < 3; pass += 1) expect(await passOnce(hook)).toMatchObject({ ok: true });
      expect(left(), cause).toEqual(once);
      clock.ahead = RELEASE_RETRY_MS;
      await passOnce(hook);
      expect(left().deferred, cause).toBe(2);
      await rig.wave.shutdown();
    }
  }, 60_000);

  it('releases at most three lanes in a pass, failed calls included, and leaves the rest for later passes', async () => {
    for (const outcome of ['released', 'threw'] as const) {
      const ids = ['job-a', 'job-b', 'job-c', 'job-d', 'job-e'];
      const ledger = new FakeLedger();
      for (const id of ids) ledger.job(id, 'done');
      const gone = new Set<string>();
      const { ops, calls } = fakeOps({
        releaseLane: async ({ jobId }) => {
          if (outcome === 'threw') throw new Error('unfinished merge');
          gone.add(jobId);
        },
      });
      const hook = createSilasAutopilotHook({
        ledger: ledger.port, config: enforceAll, ops,
        digest: async () => digest({ releaseEligible: ids.filter((id) => !gone.has(id)).map((jobId) => releaseRow({ jobId })) }),
      });
      const asked = () => calls.map((call) => call.input['jobId']);
      await passOnce(hook);
      expect(asked(), outcome).toEqual(['job-a', 'job-b', 'job-c']);
      await passOnce(hook);
      expect(asked(), outcome).toEqual(ids);
    }
  });

  it('with the defaults, the pass releases a finished job\'s lane and the sweep delivers no wake for it', async () => {
    const repo = makeFixtureRepo('autopilot-default-release');
    repos.push(repo);
    const root = mkdtempSync(join(tmpdir(), 'autopilot-default-release-'));
    dirs.push(root);
    const ledger = new LedgerApi(new LedgerDb(join(root, 'data')).handle, {});
    const worktrees = new WorktreeManager({
      ledger, root: join(root, 'lanes'), preserveRoot: join(root, 'preserves'), setupTimeoutMs: 30_000, enumerateProcesses: () => [],
    });
    ledger.addJob({ id: 'job-finished', repo: 'autopilot-default-release', title: 't', briefing: 'b', deliverable: 'review' });
    ledger.setJobStatus('job-finished', 'working');
    const lane = await worktrees.createJobWorktree({ repoPath: repo.path, jobId: 'job-finished' });
    ledger.setJobStatus('job-finished', 'done');
    const later = (): number => Date.now() + 2 * 3_600_000;
    const digestFor = (trigger: string) => computeSilasDigest({
      ledger, worktrees, blockersForRound: consolidatedBlockersFor(ledger), config: DEFAULT_SILAS_CONFIG, trigger, now: later,
    });
    const ops = createSilasAutopilotOps({
      ...nativeSeams, ledger, worktrees, wave: waveStub(), registry: {} as never,
      dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: async () => [] }, resolveRemote: () => null,
    });
    expect((await digestFor('sweep')).releaseEligible.map((row) => row.jobId)).toEqual(['job-finished']);
    let slotWakes = 0;
    const driver = new SilasDriver({
      slot: { ensure: async () => { slotWakes += 1; throw new Error('no model wake in this composition test'); } },
      ledger, worktrees, config: DEFAULT_SILAS_CONFIG, ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' },
      skills: [], now: later,
      onDeterministicPass: createSilasAutopilotHook({ ledger, config: DEFAULT_SILAS_AUTOPILOT_CONFIG, ops, digest: digestFor }),
    });
    await driver.trigger({ kind: 'sweep' });
    expect(worktrees.getWorktree(lane.id)?.status).toBe('swept');
    expect(ledger.latestJobEvent('job-finished', 'silas.lane-released')?.payload).toMatchObject({
      worktree_id: lane.id, rule_id: 'sweep-ack', source: AUTOPILOT_SOURCE,
    });
    // The recomputed digest has no row left, so no wake is bought (#243).
    expect((await digestFor('sweep')).releaseEligible).toEqual([]);
    expect(slotWakes).toBe(0);
    expect(count(ledger, 'silas.wake')).toBe(0);
  });

  it('with the defaults, the pass starts the review of a green delivered head and no wake is delivered for that row', async () => {
    const rig = await reviewRig('job-green', true);
    expect((await rig.digestFor('job.delivered')).prWithoutReview.map((row) => row.jobId)).toEqual(['job-green']);
    let slotWakes = 0;
    const driver = new SilasDriver({
      slot: { ensure: async () => { slotWakes += 1; throw new Error('no model wake in this composition test'); } },
      ledger: rig.ledger, worktrees: rig.lanes, config: DEFAULT_SILAS_CONFIG,
      ops: { baseUrl: 'http://127.0.0.1:0', configPath: 'unused' }, skills: [], now: rig.later,
      onDeterministicPass: createSilasAutopilotHook({
        ledger: rig.ledger, config: DEFAULT_SILAS_AUTOPILOT_CONFIG, ops: rig.ops, digest: rig.digestFor,
      }),
    });
    await driver.trigger({ kind: 'job.delivered', jobId: 'job-green' });
    expect(rig.ledger.latestJobEvent('job-green', 'silas.review-triggered')?.payload).toMatchObject({
      route: 'perkins', rule_id: 'pr-review-trigger', source: AUTOPILOT_SOURCE,
    });
    expect(rig.ledger.listRounds('job-green')).toHaveLength(1);
    expect((await rig.digestFor('sweep')).prWithoutReview).toEqual([]);
    expect(slotWakes).toBe(0);
    expect(count(rig.ledger, 'silas.wake')).toBe(0);
    await rig.wave.shutdown();
  }, 60_000);
});
