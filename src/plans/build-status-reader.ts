import { ownerReadyRow, type OwnerPrView } from '../board/owner-actions.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from '../dispatch/gitlab-poll.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import { canonical, digest } from '../intake/types.js';
import type { JobSummary, LedgerApi } from '../ledger/api.js';
import type { PlanBuildApproval, PlanRecord } from '../ledger/plans.js';
import type { BlueprintDocument } from './blueprint-doc.js';
import { buildStatus, type HandedOverHeist } from './build-status.js';
import type { BuildStatus, BuildSummary } from './build-status-types.js';
import { BLUEPRINT_FILE_HEIST, planBuildCapture, planBuildIntakePlan } from './build-slice.js';

/**
 * Reads the records a plan's build status is computed from
 * (src/plans/build-status.ts) and keeps that read cheap enough for every
 * poll of the board and of `GET /api/plans`:
 *
 * - the build approvals of every plan asked about: one statement;
 * - which pipeline entry each approved heist became, and the heist as intake
 *   took it: read from intake's approvals once per new approval of the
 *   plan, then kept (approvals never change);
 * - the newest Blueprint version's document and its heists as intake would
 *   take them: read once per new version, then kept;
 * - the pipeline entries and their jobs: one statement each for every plan
 *   asked about;
 * - the owner-ready gate for each job in review: kept per job until the job
 *   records a newer event (one statement checks every job's newest seq) or
 *   its GitLab evidence ages out.
 *
 * It also tells a plan's open page when a heist of the plan changes state
 * (`watch`): a ledger event about one of its heists' entries or jobs
 * recomputes the plan's status after the event, and a change of any heist's
 * state or words calls the page back. Nothing polls.
 */

export type BuildStatusLedger = Pick<LedgerApi,
  | 'listPlanBuildApprovalsOf' | 'listApprovedIntakeReviews' | 'getPlanBlueprint'
  | 'pipelineEntryStatuses' | 'jobsByIds' | 'latestJobEventSeqs'
  | 'listRounds' | 'latestRoundEvent' | 'workRevisionState' | 'latestJobEvent' | 'listPlans'>;

/** A plan as the reader needs it. */
export type BuildStatusPlan = Pick<PlanRecord, 'id' | 'name' | 'blueprintRevision'>;

export interface BuildStatusReaderOptions {
  readonly ledger: BuildStatusLedger;
  /** The path of a managed repository, by its name; null when it is not one now. */
  readonly repoPath: (name: string) => string | null;
  /**
   * Whether GC merges this head of this job by itself (automatic merging,
   * #702): such a heist is `merging`, never "ready for you to merge". The
   * seam for src/dispatch/auto-merge.ts's `autoMergeHasHead(ledger, jobId,
   * sha, now)`; absent, GC merges nothing by itself.
   */
  readonly mergesItself?: (jobId: string, sha: string) => boolean;
  readonly now?: () => number;
  /** The ledger's events: with it, `watch` hears a heist change state. */
  readonly bus?: Pick<EventBus, 'subscribe'>;
  readonly log?: (level: 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

/** Which plan heist a job builds (the board's in-flight rows name it). */
export interface JobPlan {
  readonly planId: string;
  readonly planName: string;
  readonly key: string;
  /** The heist's title and the requirement ids it builds, as the newest
   * version says (as it was handed over, for one the newest has dropped). */
  readonly title: string;
  readonly requirements: readonly string[];
}

/** What the board reads for its plans in one pass. */
export interface PlanBuildsView {
  /** Each plan's build in a few numbers, by plan id. */
  readonly summaries: ReadonlyMap<string, BuildSummary | null>;
  /** Every job a heist of these plans became, by job id. */
  readonly jobs: ReadonlyMap<string, JobPlan>;
}

export interface BuildStatusReader {
  /** One plan's build status; null without a build plan or any approval. */
  status(plan: BuildStatusPlan): BuildStatus | null;
  /** The plans' builds in a few numbers, by plan id, in one read. */
  summaries(plans: readonly BuildStatusPlan[]): ReadonlyMap<string, BuildSummary | null>;
  /** The plans' builds in a few numbers and every job their heists
   * became, in one read (the board's PLANS band and in-flight rows). */
  board(plans: readonly BuildStatusPlan[]): PlanBuildsView;
  /** Call `listener` after a heist of the plan changes state; returns the
   * way to stop. */
  watch(plan: BuildStatusPlan, listener: () => void): () => void;
  dispose(): void;
}

interface Handed {
  /** Approval ids, in order: a new approval reads the plan's intake again. */
  readonly signature: string;
  readonly heists: readonly HandedOverHeist[];
}

interface Version {
  readonly revision: number;
  readonly document: BlueprintDocument | null;
  readonly identities: ReadonlyMap<string, string>;
}

interface Gate {
  readonly seq: number;
  /** When the evidence the answer rests on ages out (GitLab); Infinity otherwise. */
  readonly until: number;
  readonly row: OwnerPrView | null;
}

/** The most jobs whose gate answer is kept; past it the cache starts again. */
const GATE_CACHE_MAX = 2000;

/** A briefing's heist and plan, as the hand-off wrote them. */
function briefingHeist(briefing: string, entryId: string): { readonly identity: string; readonly title: string; readonly covers: readonly string[]; readonly revision: number } {
  const parsed = JSON.parse(briefing) as { readonly heist?: unknown; readonly plan?: { readonly version?: unknown; readonly requirements?: unknown } };
  const heist = parsed.heist as { readonly title?: unknown } | undefined;
  const version = parsed.plan?.version;
  const requirements = parsed.plan?.requirements;
  if (heist === undefined || typeof heist.title !== 'string' || typeof version !== 'number' || !Array.isArray(requirements)) {
    throw new Error(`build status: the briefing of pipeline entry "${entryId}" is not a plan heist's`);
  }
  const covers = requirements.map((requirement) => (requirement as { readonly id?: unknown }).id);
  if (!covers.every((id): id is string => typeof id === 'string')) throw new Error(`build status: the briefing of pipeline entry "${entryId}" names a requirement without an id`);
  return { identity: digest(canonical(heist)), title: heist.title, covers, revision: version };
}

function summariesOf(plans: readonly BuildStatusPlan[], statuses: ReadonlyMap<string, { readonly status: BuildStatus | null }>): ReadonlyMap<string, BuildSummary | null> {
  return new Map(plans.map((plan) => [plan.id, statuses.get(plan.id)?.status?.summary ?? null] as const));
}

export function createBuildStatusReader(options: BuildStatusReaderOptions): BuildStatusReader {
  const { ledger } = options;
  const now = options.now ?? Date.now;
  const handedCache = new Map<string, Handed>();
  const versionCache = new Map<string, Version>();
  const gateCache = new Map<string, Gate>();

  /** Every heist the plan's approvals handed over, oldest first. */
  function handedOver(plan: BuildStatusPlan, approvals: readonly PlanBuildApproval[]): readonly HandedOverHeist[] {
    const signature = approvals.map((approval) => `${approval.approvalId}@${approval.repo}`).join('\n');
    const cached = handedCache.get(plan.id);
    if (cached?.signature === signature) return cached.heists;
    const heists: HandedOverHeist[] = [];
    for (const repo of [...new Set(approvals.map((approval) => approval.repo))]) {
      const path = options.repoPath(repo);
      if (path === null) {
        // Its records are kept under the repository's path, which GC no
        // longer knows: the heists are told, and said to be unreadable.
        for (const approval of approvals.filter((candidate) => candidate.repo === repo)) {
          for (const key of approval.selected) {
            heists.push({ key, title: key, covers: [], entryId: null, revision: approval.revision, approvalId: approval.approvalId, identity: null, unreadable: `GC no longer manages ${repo}, so it cannot tell how this heist stands` });
          }
        }
        continue;
      }
      for (const review of ledger.listApprovedIntakeReviews(path, plan.id)) {
        review.selected.forEach((key, index) => {
          if (key === BLUEPRINT_FILE_HEIST) return;
          const entry = review.entries[index];
          if (entry === undefined) throw new Error(`build status: plan "${plan.id}"'s approval ${review.requestId} has no pipeline entry for ${key}`);
          heists.push({ key, ...briefingHeist(entry.briefing, entry.id), entryId: entry.id, approvalId: review.requestId, unreadable: null });
        });
      }
    }
    handedCache.set(plan.id, { signature, heists });
    return heists;
  }

  /** The newest version's document, and its heists as intake takes them. */
  function version(plan: BuildStatusPlan): Version {
    const cached = versionCache.get(plan.id);
    if (cached?.revision === plan.blueprintRevision) return cached;
    let document: BlueprintDocument | null = null;
    if (plan.blueprintRevision > 0) {
      const blueprint = ledger.getPlanBlueprint(plan.id, plan.blueprintRevision);
      document = blueprint.format === 2 ? blueprint.document : null;
    }
    const identities = new Map<string, string>();
    if (document?.build != null) {
      // Decisions reach only GC's Blueprint heist, never a build heist, so
      // a version's heists read the same without them.
      const source = { planId: plan.id, planName: plan.name, revision: plan.blueprintRevision, document, decisions: [] };
      for (const heist of planBuildIntakePlan(source, planBuildCapture(source)).heists) {
        if (heist.id !== BLUEPRINT_FILE_HEIST) identities.set(heist.id, digest(canonical(heist)));
      }
    }
    const read = { revision: plan.blueprintRevision, document, identities };
    versionCache.set(plan.id, read);
    return read;
  }

  /** The owner-ready gate's answer for each job in review, kept per job
   * until it records a newer event. */
  function gates(jobs: readonly JobSummary[]): ReadonlyMap<string, 'ready' | 'merging'> {
    const inReview = jobs.filter((job) => job.status === 'in-review' && job.prUrl !== null);
    const answers = new Map<string, 'ready' | 'merging'>();
    if (inReview.length === 0) return answers;
    const seqs = ledger.latestJobEventSeqs(inReview.map((job) => job.id));
    const at = now();
    if (gateCache.size > GATE_CACHE_MAX) gateCache.clear();
    for (const job of inReview) {
      const seq = seqs.get(job.id) ?? 0;
      let gate = gateCache.get(job.id);
      if (gate === undefined || gate.seq !== seq || at >= gate.until) {
        const rounds = ledger.listRounds(job.id).map((round) => ({ id: round.id, status: round.status, verdict: round.verdict, targetRef: round.targetRef }));
        const row = ownerReadyRow(ledger, { id: job.id, repo: job.repo, title: job.title, status: job.status, prUrl: job.prUrl, rounds }, at);
        const until = row?.provider === 'gitlab' ? Date.parse(row.checkedAt) + GITLAB_EVIDENCE_MAX_AGE_MS : Number.POSITIVE_INFINITY;
        gate = { seq, until, row };
        gateCache.set(job.id, gate);
      }
      if (gate.row !== null) answers.set(job.id, options.mergesItself?.(job.id, gate.row.sha) === true ? 'merging' : 'ready');
    }
    return answers;
  }

  /** Every plan's records in one pass, and each plan's status. */
  function read(plans: readonly BuildStatusPlan[]): ReadonlyMap<string, { readonly status: BuildStatus | null; readonly handed: readonly HandedOverHeist[] }> {
    const approvals = ledger.listPlanBuildApprovalsOf(plans.map((plan) => plan.id));
    const handed = new Map(plans.map((plan) => [plan.id, handedOver(plan, approvals.get(plan.id) ?? [])]));
    const entryIds = [...handed.values()].flatMap((heists) => heists.flatMap((heist) => (heist.entryId === null ? [] : [heist.entryId])));
    const entries = entryIds.length === 0 ? new Map() : ledger.pipelineEntryStatuses(entryIds);
    const jobIds = [...entries.values()].flatMap((entry) => (entry.jobId === null ? [] : [entry.jobId]));
    const jobs = jobIds.length === 0 ? new Map<string, JobSummary>() : ledger.jobsByIds(jobIds);
    const review = gates([...jobs.values()]);
    const out = new Map<string, { readonly status: BuildStatus | null; readonly handed: readonly HandedOverHeist[] }>();
    for (const plan of plans) {
      const newest = version(plan);
      const mine = handed.get(plan.id) ?? [];
      out.set(plan.id, {
        status: buildStatus({
          revision: newest.revision, document: newest.document, identities: newest.identities, handedOver: mine,
          newestApproval: approvals.get(plan.id)?.at(-1)?.approvalId ?? null, entries, jobs, review,
        }),
        handed: mine,
      });
    }
    return out;
  }

  // ── Watching: a heist of a watched plan changes state ──────────────
  const watchers = new Map<string, { plan: BuildStatusPlan; readonly listeners: Set<() => void>; ids: ReadonlySet<string>; seen: string }>();
  const dirty = new Set<string>();
  let flushing: NodeJS.Immediate | null = null;

  function fingerprint(status: BuildStatus | null): string {
    return status === null ? '' : status.heists.map((heist) => `${heist.key}\u0000${heist.state}\u0000${heist.words}`).join('\u0001');
  }
  function refresh(planId: string): void {
    const watched = watchers.get(planId);
    if (watched === undefined) return;
    // Margo may have written a version since: read the plan as it is now.
    watched.plan = ledger.listPlans().find((plan) => plan.id === planId) ?? watched.plan;
    const result = read([watched.plan]).get(planId)!;
    watched.ids = idsOf(result.handed, result.status);
    const seen = fingerprint(result.status);
    if (seen === watched.seen) return;
    watched.seen = seen;
    for (const listener of [...watched.listeners]) {
      try { listener(); } catch (error) { options.log?.('warn', 'build status listener failed', { plan_id: planId, error: String(error) }); }
    }
  }
  function idsOf(handed: readonly HandedOverHeist[], status: BuildStatus | null): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const heist of handed) if (heist.entryId !== null) ids.add(heist.entryId);
    for (const heist of status?.heists ?? []) if (heist.jobId !== null) ids.add(heist.jobId);
    return ids;
  }
  function flush(): void {
    flushing = null;
    for (const planId of [...dirty]) {
      dirty.delete(planId);
      try { refresh(planId); } catch (error) { options.log?.('error', 'build status refresh failed', { plan_id: planId, error: String(error) }); }
    }
  }
  /** The entry or job ids an event is about. */
  function eventIds(event: BusEvent): readonly string[] {
    const ids: string[] = [];
    if (event.jobId !== null) ids.push(event.jobId);
    const payload = event.payload;
    if (typeof payload === 'object' && payload !== null) {
      for (const field of ['entry_id', 'job_id']) {
        const value = (payload as Record<string, unknown>)[field];
        if (typeof value === 'string') ids.push(value);
      }
    }
    return ids;
  }
  const unsubscribe = options.bus?.subscribe((event) => {
    if (watchers.size === 0) return;
    const ids = eventIds(event);
    // A new approval or version of a watched plan changes which heists and
    // entries it has.
    const planId = event.kind.startsWith('plan.') ? (event.payload as { planId?: unknown } | null)?.planId : undefined;
    for (const [id, watched] of watchers) {
      if (planId === id || ids.some((candidate) => watched.ids.has(candidate))) dirty.add(id);
    }
    if (dirty.size > 0 && flushing === null) flushing = setImmediate(flush);
  }) ?? (() => {});

  return {
    status: (plan) => read([plan]).get(plan.id)!.status,
    summaries: (plans) => summariesOf(plans, read(plans)),
    board(plans) {
      const statuses = read(plans);
      const jobs = new Map<string, JobPlan>();
      for (const plan of plans) {
        const { status, handed } = statuses.get(plan.id)!;
        const planned = new Map((version(plan).document?.build?.heists ?? []).map((heist) => [heist.key, heist.title]));
        for (const heist of status?.heists ?? []) {
          if (heist.jobId === null) continue;
          const title = planned.get(heist.key) ?? [...handed].reverse().find((candidate) => candidate.key === heist.key)?.title ?? heist.key;
          jobs.set(heist.jobId, { planId: plan.id, planName: plan.name, key: heist.key, title, requirements: heist.requirements });
        }
      }
      return { summaries: summariesOf(plans, statuses), jobs };
    },
    watch(plan, listener) {
      let watched = watchers.get(plan.id);
      if (watched === undefined) {
        const result = read([plan]).get(plan.id)!;
        watched = { plan, listeners: new Set(), ids: idsOf(result.handed, result.status), seen: fingerprint(result.status) };
        watchers.set(plan.id, watched);
      }
      watched.plan = plan;
      watched.listeners.add(listener);
      return () => {
        const current = watchers.get(plan.id);
        if (current === undefined) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) watchers.delete(plan.id);
      };
    },
    dispose() {
      unsubscribe();
      watchers.clear();
      dirty.clear();
      if (flushing !== null) clearImmediate(flushing);
      flushing = null;
    },
  };
}
