import { ownerReadyRow, readBranchEvidence, readOwnerEvidence } from '../board/owner-actions.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from '../dispatch/gitlab-poll.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { IntakeReviewRecord } from '../intake/types.js';
import type { JobSummary, LedgerApi } from '../ledger/api.js';
import type { PlanBuildState, PlanRecord } from '../ledger/plans.js';
import type { BlueprintDocument } from './blueprint-doc.js';
import { buildStatus, UNREADABLE_STATUS, UNMANAGED_REMEDY, type HandedOverHeist, type HoldActor, type JobReview } from './build-status.js';
import type { BuildStatus, BuildSummary } from './build-status-types.js';
import { BLUEPRINT_FILE_HEIST, planEntryIdentity, planIntakeId, planVersionIdentities } from './build-slice.js';

/**
 * Reads the records a plan's build status is computed from
 * (src/plans/build-status.ts) and keeps that read cheap enough for every
 * poll of the board and of `GET /api/plans`:
 *
 * - what each plan asked about keeps of its hand-overs, from its newest
 *   approval (`plan.build-approved` carries them, #721): one statement;
 * - the heist as intake took it: each approval's intake record (under
 *   `<planId>.<approvalId>`) read once, then kept (an approval never
 *   changes), so a new approval reads only itself;
 * - the newest Blueprint version's document and its heists' identities
 *   (`planVersionIdentities`): read once per new version, then kept;
 * - the pipeline entries and their jobs: one statement each for every plan
 *   asked about;
 * - the owner-ready gate and the pull request's state for each job in
 *   review: kept per job until the job records a newer event (one statement
 *   checks every job's newest seq) or its GitLab evidence ages out.
 *
 * It also tells a plan's open page when a heist of the plan changes state
 * (`watch`): a ledger event about one of its heists' entries or jobs, or
 * about the plan, recomputes the plan's status after the event, and a
 * change of any heist's state or words calls the page back. What only time
 * changes (GitLab evidence ageing out, GC's merge request going unanswered)
 * is heard by one timer, set at the earliest moment any watched answer can
 * expire and set anew on each read; none when nothing can. It is never set
 * for more than ten minutes (a timer's clock stops while the computer
 * sleeps): when it fires and nothing has run out, it sets itself again. A
 * refresh that fails is tried again later, longer each time, and logged a
 * few times only; a good read starts afresh. Nothing polls.
 *
 * One plan GC can't read shows as `UNREADABLE_STATUS` and is logged with
 * its name; the other plans are untouched.
 */

export type BuildStatusLedger = Pick<LedgerApi,
  | 'planBuildStatesOf' | 'listApprovedIntakeReviews' | 'listPlanBuildApprovals' | 'getPlanBlueprint' | 'planBuildSource'
  | 'pipelineEntryStatuses' | 'jobsByIds' | 'latestJobEventSeqs' | 'latestEventByPayloadField'
  | 'listRounds' | 'latestRoundEvent' | 'workRevisionState' | 'latestJobEvent' | 'listPlans'>;

/** A plan as the reader needs it. */
export type BuildStatusPlan = Pick<PlanRecord, 'id' | 'name' | 'blueprintRevision'>;

export interface BuildStatusReaderOptions {
  readonly ledger: BuildStatusLedger;
  /** The path of a managed repository, by its name; null when it is not one now. */
  readonly repoPath: (name: string) => string | null;
  /** Where intake keeps the records of a repository GC no longer manages
   * (`<workspace>/<name>`); null, or absent, when GC can't tell. */
  readonly recordsPath?: (name: string) => string | null;
  /**
   * Until when GC merges this head of this job by itself (automatic merging,
   * #702), or null when it does not: such a heist is `merging`, never "ready
   * for you to merge". The seam for src/dispatch/auto-merge.ts's
   * `autoMergeHeadUntil(ledger, jobId, sha, now)`, the answer FOR YOU's
   * `autoMergeHasHead` gives; absent, GC merges nothing by itself.
   */
  readonly mergesItself?: (jobId: string, sha: string, now: number) => number | null;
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
  /** The newest approval, where its records are and whether GC manages its
   * repository: a new approval reads only itself from intake. */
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
  /** The head the owner-ready gate passed, or null. */
  readonly sha: string | null;
  /** Where the pull request was closed without merging, or null. */
  readonly closed: 'GitHub' | 'GitLab' | null;
}

/** One plan's read: its status, the heists handed over, the job each of
 * their entries became (by job id: the heist's key), and the earliest
 * moment an answer it rests on can expire (Infinity: none can). */
interface PlanRead {
  readonly status: BuildStatus | null;
  readonly handed: readonly HandedOverHeist[];
  readonly jobs: ReadonlyMap<string, string>;
  readonly expires: number;
}

/** The most jobs (or entries) whose answer is kept; past it the cache starts again. */
const GATE_CACHE_MAX = 2000;
/** The longest a timer is set for: a timer's clock stops while the
 * computer sleeps, so a long one would fire late by the time it slept. */
export const LONGEST_TIMER_MS = 10 * 60_000;
/** After a refresh that failed: the first wait, doubled each time up to
 * the longest timer; past this many failures it is no longer logged. */
const RETRY_FIRST_MS = 1_000;
export const REFRESH_FAILURES_LOGGED = 3;

/** Who a `pipeline.held` names. */
function holdActor(by: unknown): HoldActor {
  return by === 'gru' || by === 'silas' || by === 'gc' ? by : 'owner';
}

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
  return { identity: planEntryIdentity(briefing), title: heist.title, covers, revision: version };
}

/** The heists one approval's intake records handed over (GC's own
 * Blueprint heist left out), by entry id, as `selected[i]` became
 * `entries[i]`. */
function reviewHeists(planId: string, approvalId: string, reviews: readonly IntakeReviewRecord[]): ReadonlyMap<string, HandedOverHeist> {
  const out = new Map<string, HandedOverHeist>();
  for (const review of reviews) {
    review.selected.forEach((key, index) => {
      if (key === BLUEPRINT_FILE_HEIST) return;
      const entry = review.entries[index];
      if (entry === undefined) throw new Error(`build status: plan "${planId}"'s approval ${approvalId} has no pipeline entry for ${key}`);
      const known = out.get(entry.id);
      if (known !== undefined && known.key !== key) throw new Error(`build status: plan "${planId}"'s approval ${approvalId} lists pipeline entry "${entry.id}" for both "${known.key}" and "${key}"`);
      out.set(entry.id, { key, ...briefingHeist(entry.briefing, entry.id), entryId: entry.id, approvalId, unmanaged: null, unreadable: null });
    });
  }
  return out;
}

function summariesOf(plans: readonly BuildStatusPlan[], statuses: ReadonlyMap<string, { readonly status: BuildStatus | null }>): ReadonlyMap<string, BuildSummary | null> {
  return new Map(plans.map((plan) => [plan.id, statuses.get(plan.id)?.status?.summary ?? null] as const));
}

export function createBuildStatusReader(options: BuildStatusReaderOptions): BuildStatusReader {
  const { ledger } = options;
  // Read the clock on each call, never a copy of `Date.now` taken once.
  const now = options.now ?? ((): number => Date.now());
  const handedCache = new Map<string, Handed>();
  /** Each approval's intake records read, by repository path and intake id. */
  const reviewCache = new Map<string, ReadonlyMap<string, HandedOverHeist>>();
  const versionCache = new Map<string, Version>();
  const gateCache = new Map<string, Gate>();
  const holdCache = new Map<string, { readonly reason: string; readonly by: HoldActor }>();
  /** The error each plan GC can't read last logged, so a poll logs it once. */
  const failing = new Map<string, string>();

  /**
   * What the plan keeps of its hand-overs, as its newest approval left them
   * (by heist, the newest and the newest that had started before it), each
   * as intake took it. A plan's repository never changes, so all its
   * approvals' records are under that repository's path.
   */
  function handedOver(plan: BuildStatusPlan, state: PlanBuildState | null): readonly HandedOverHeist[] {
    if (state === null) return [];
    const repo = state.approval.repo;
    const managed = options.repoPath(repo);
    const path = managed ?? options.recordsPath?.(repo) ?? null;
    const signature = `${state.approval.approvalId}@${path ?? ''}:${managed === null ? 'unmanaged' : 'managed'}`;
    const cached = handedCache.get(plan.id);
    if (cached?.signature === signature) return cached.heists;
    const kept = state.handOvers.filter((item) => item.key !== BLUEPRINT_FILE_HEIST);
    const reads = new Map<string, ReadonlyMap<string, HandedOverHeist>>();
    for (const approvalId of new Set(kept.map((item) => item.approvalId))) {
      if (path === null) break;
      const intakeId = planIntakeId(plan.id, approvalId);
      const cacheKey = `${path}\u0000${intakeId}`;
      let read = reviewCache.get(cacheKey);
      if (read === undefined) {
        read = reviewHeists(plan.id, approvalId, ledger.listApprovedIntakeReviews(path, intakeId));
        // An approval is recorded once intake holds it: none here is kept
        // unread, as GC may find the repository again.
        if (read.size > 0) reviewCache.set(cacheKey, read);
      }
      reads.set(approvalId, read);
    }
    /** An approval's version, for a heist whose records GC can't read. */
    let versions: ReadonlyMap<string, number> | null = null;
    const versionOf = (approvalId: string): number => {
      versions ??= new Map(ledger.listPlanBuildApprovals(plan.id, Number.MAX_SAFE_INTEGER).map((approval) => [approval.approvalId, approval.revision]));
      const revision = versions.get(approvalId);
      if (revision === undefined) throw new Error(`build status: plan "${plan.id}" has no approval ${approvalId}`);
      return revision;
    };
    const heists = kept.map((item): HandedOverHeist => {
      const approvalReads = reads.get(item.approvalId);
      const found = approvalReads?.get(item.entryId);
      if (found !== undefined) {
        if (found.key !== item.key) throw new Error(`build status: intake holds plan "${plan.id}"'s approval ${item.approvalId} entry ${item.entryId} as "${found.key}", not "${item.key}"`);
        return managed === null ? { ...found, unmanaged: repo } : found;
      }
      if (managed !== null || (approvalReads !== undefined && approvalReads.size > 0)) throw new Error(`build status: intake holds no record of plan "${plan.id}"'s approval ${item.approvalId} for ${item.key}`);
      // Its records are kept under the repository's path, which GC can't
      // find now: the heist is told, and said to be unreadable.
      return {
        key: item.key, title: item.title, covers: [], entryId: null, revision: versionOf(item.approvalId), approvalId: item.approvalId, identity: item.identity,
        unmanaged: repo, unreadable: `GC no longer manages ${repo}, so it can't tell how this heist stands: ${UNMANAGED_REMEDY}`,
      };
    });
    handedCache.set(plan.id, { signature, heists });
    return heists;
  }

  /** The newest version's document, and its heists' identities. */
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
      // The same identities the hand-off compares: a heist reads the same
      // exactly when a minion would get the same heist and slice.
      for (const [key, identity] of planVersionIdentities(ledger.planBuildSource(plan.id, plan.blueprintRevision))) {
        if (key !== BLUEPRINT_FILE_HEIST) identities.set(key, identity);
      }
    }
    const read = { revision: plan.blueprintRevision, document, identities };
    versionCache.set(plan.id, read);
    return read;
  }

  /** The owner-ready gate's answer and the pull request's state for each
   * job in review, kept per job until it records a newer event; and the
   * earliest moment any answer can expire. */
  function gates(jobs: readonly JobSummary[]): { readonly answers: ReadonlyMap<string, JobReview>; readonly expiry: ReadonlyMap<string, number> } {
    const inReview = jobs.filter((job) => (job.status === 'in-review' || job.status === 'delivered') && job.prUrl !== null);
    const answers = new Map<string, JobReview>();
    const expiry = new Map<string, number>();
    if (inReview.length === 0) return { answers, expiry };
    const seqs = ledger.latestJobEventSeqs(inReview.map((job) => job.id));
    const at = now();
    if (gateCache.size > GATE_CACHE_MAX) gateCache.clear();
    for (const job of inReview) {
      const seq = seqs.get(job.id) ?? 0;
      let gate = gateCache.get(job.id);
      if (gate === undefined || gate.seq !== seq || at >= gate.until) {
        const rounds = ledger.listRounds(job.id).map((round) => ({ id: round.id, status: round.status, verdict: round.verdict, targetRef: round.targetRef }));
        const row = ownerReadyRow(ledger, { id: job.id, repo: job.repo, title: job.title, status: job.status, prUrl: job.prUrl, rounds }, at);
        const evidence = row === null ? readOwnerEvidence(ledger, job, at) : null;
        const closed = evidence === null || evidence.open || evidence.merged ? null
          : evidence.provider === 'gitlab' ? 'GitLab'
            : readBranchEvidence(ledger, job.id)?.state.prOpen === false && evidence.changeUrl === job.prUrl ? 'GitHub' : null;
        const observedAt = row?.provider === 'gitlab' ? Date.parse(row.checkedAt) : evidence?.provider === 'gitlab' ? Date.parse(evidence.observedAt) : Number.NaN;
        const until = Number.isFinite(observedAt) ? observedAt + GITLAB_EVIDENCE_MAX_AGE_MS : Number.POSITIVE_INFINITY;
        gate = { seq, until, sha: row?.sha ?? null, closed };
        gateCache.set(job.id, gate);
      }
      let expires = gate.until;
      if (gate.sha !== null) {
        const merging = options.mergesItself?.(job.id, gate.sha, at) ?? null;
        if (merging !== null) expires = Math.min(expires, merging);
        answers.set(job.id, { kind: merging === null ? 'ready' : 'merging' });
      } else if (gate.closed !== null) {
        answers.set(job.id, { kind: 'closed', host: gate.closed });
      }
      if (Number.isFinite(expires)) expiry.set(job.id, expires);
    }
    return { answers, expiry };
  }

  /** Who placed each held entry's hold, kept while its reason stands. */
  function holds(entries: ReadonlyMap<string, { readonly holdReason: string | null }>): ReadonlyMap<string, HoldActor> {
    const out = new Map<string, HoldActor>();
    if (holdCache.size > GATE_CACHE_MAX) holdCache.clear();
    for (const [id, entry] of entries) {
      if (entry.holdReason === null || entry.holdReason.trim() === '') continue;
      let known = holdCache.get(id);
      if (known?.reason !== entry.holdReason) {
        const event = ledger.latestEventByPayloadField('pipeline.held', 'entry_id', id);
        known = { reason: entry.holdReason, by: holdActor((event?.payload as { by?: unknown } | null)?.by) };
        holdCache.set(id, known);
      }
      out.set(id, known.by);
    }
    return out;
  }

  /** Every plan's records in one pass, and each plan's status. A plan GC
   * can't read is told so, logged with its name, and leaves the others be. */
  function read(plans: readonly BuildStatusPlan[]): ReadonlyMap<string, PlanRead> {
    const states = ledger.planBuildStatesOf(plans.map((plan) => plan.id));
    const handed = new Map<string, readonly HandedOverHeist[] | Error>();
    for (const plan of plans) {
      try { handed.set(plan.id, handedOver(plan, states.get(plan.id) ?? null)); } catch (error) { handed.set(plan.id, error instanceof Error ? error : new Error(String(error))); }
    }
    const readable = [...handed.values()].flatMap((heists) => (heists instanceof Error ? [] : [heists]));
    const entryIds = readable.flatMap((heists) => heists.flatMap((heist) => (heist.entryId === null ? [] : [heist.entryId])));
    const entries = entryIds.length === 0 ? new Map() : ledger.pipelineEntryStatuses(entryIds);
    const jobIds = [...entries.values()].flatMap((entry) => (entry.jobId === null ? [] : [entry.jobId]));
    const jobs = jobIds.length === 0 ? new Map<string, JobSummary>() : ledger.jobsByIds(jobIds);
    const review = gates([...jobs.values()]);
    const held = holds(entries);
    const out = new Map<string, PlanRead>();
    /** The job each entry of these heists became: whichever approval made it. */
    const jobsOf = (heists: readonly HandedOverHeist[]): ReadonlyMap<string, string> => {
      const found = new Map<string, string>();
      for (const heist of heists) {
        const jobId = heist.entryId === null ? null : entries.get(heist.entryId)?.jobId ?? null;
        if (jobId !== null) found.set(jobId, heist.key);
      }
      return found;
    };
    for (const plan of plans) {
      const mine = handed.get(plan.id);
      try {
        if (mine instanceof Error) throw mine;
        const heists = mine ?? [];
        const newest = version(plan);
        const status = buildStatus({
          revision: newest.revision, document: newest.document, identities: newest.identities, handedOver: heists,
          entries, jobs, holds: held, review: review.answers,
        });
        let expires = Number.POSITIVE_INFINITY;
        for (const heist of status?.heists ?? []) if (heist.jobId !== null) expires = Math.min(expires, review.expiry.get(heist.jobId) ?? Number.POSITIVE_INFINITY);
        failing.delete(plan.id);
        out.set(plan.id, { status, handed: heists, jobs: jobsOf(heists), expires });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (failing.get(plan.id) !== message) {
          failing.set(plan.id, message);
          options.log?.('error', 'build status: GC can\'t tell how this plan\'s build stands', { plan_id: plan.id, plan_name: plan.name, error: message });
        }
        const heists = mine instanceof Error || mine === undefined ? [] : mine;
        out.set(plan.id, { status: UNREADABLE_STATUS, handed: heists, jobs: jobsOf(heists), expires: Number.POSITIVE_INFINITY });
      }
    }
    return out;
  }

  // ── Watching: a heist of a watched plan changes state ──────────────
  interface Watched {
    plan: BuildStatusPlan;
    readonly listeners: Set<() => void>;
    ids: ReadonlySet<string>;
    seen: string;
    /** The earliest moment an answer this plan's status rests on can expire,
     * or, after a refresh that failed, when to try again. */
    expires: number;
    /** Refreshes that failed in a row. */
    failures: number;
  }
  const watchers = new Map<string, Watched>();
  const dirty = new Set<string>();
  let flushing: NodeJS.Immediate | null = null;
  let timer: NodeJS.Timeout | null = null;

  function fingerprint(status: BuildStatus | null): string {
    return status === null ? '' : `${status.summary.unreadable}\u0001${status.heists.map((heist) => `${heist.key}\u0000${heist.state}\u0000${heist.words}\u0000${heist.changed ?? ''}`).join('\u0001')}`;
  }
  /** One timer, at the earliest moment any watched answer can expire; none
   * when nothing can. Set anew after each read of a watched plan. */
  function arm(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const earliest = Math.min(...[...watchers.values()].map((watched) => watched.expires));
    if (!Number.isFinite(earliest)) return;
    timer = setTimeout(() => {
      timer = null;
      const at = now();
      for (const [id, watched] of watchers) if (watched.expires <= at) dirty.add(id);
      flush();
    }, Math.min(LONGEST_TIMER_MS, Math.max(0, earliest - now())));
    timer.unref();
  }
  function refresh(planId: string): void {
    const watched = watchers.get(planId);
    if (watched === undefined) return;
    // Margo may have written a version since: read the plan as it is now.
    watched.plan = ledger.listPlans().find((plan) => plan.id === planId) ?? watched.plan;
    const result = read([watched.plan]).get(planId)!;
    watched.failures = 0;
    watched.ids = idsOf(result.handed, result.status);
    watched.expires = result.expires;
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
      try { refresh(planId); } catch (error) { refreshFailed(planId, error); }
    }
    arm();
  }
  /** Try again later, longer each time; log the first few only. */
  function refreshFailed(planId: string, error: unknown): void {
    const watched = watchers.get(planId);
    if (watched === undefined) return;
    watched.failures += 1;
    watched.expires = now() + Math.min(LONGEST_TIMER_MS, RETRY_FIRST_MS * 2 ** (watched.failures - 1));
    if (watched.failures > REFRESH_FAILURES_LOGGED) return;
    const last = watched.failures === REFRESH_FAILURES_LOGGED;
    options.log?.('error', last ? 'build status refresh failed again: GC keeps trying, and logs it again once a read works and fails anew' : 'build status refresh failed', { plan_id: planId, error: String(error), failures: watched.failures });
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
        const { status, handed, jobs: keys } = statuses.get(plan.id)!;
        const planned = new Map((versionCache.get(plan.id)?.document?.build?.heists ?? []).map((heist) => [heist.key, heist.title]));
        // Each job finds its plan through its own entry, whichever approval
        // made it: the work as approved and a change beside it alike.
        for (const [jobId, key] of keys) {
          const last = [...handed].reverse().find((candidate) => candidate.key === key);
          const title = planned.get(key) ?? last?.title ?? key;
          const requirements = status?.heists.find((heist) => heist.key === key)?.requirements ?? last?.covers ?? [];
          jobs.set(jobId, { planId: plan.id, planName: plan.name, key, title, requirements });
        }
      }
      return { summaries: summariesOf(plans, statuses), jobs };
    },
    watch(plan, listener) {
      let watched = watchers.get(plan.id);
      if (watched === undefined) {
        const result = read([plan]).get(plan.id)!;
        watched = { plan, listeners: new Set(), ids: idsOf(result.handed, result.status), seen: fingerprint(result.status), expires: result.expires, failures: 0 };
        watchers.set(plan.id, watched);
        arm();
      }
      watched.plan = plan;
      watched.listeners.add(listener);
      return () => {
        const current = watchers.get(plan.id);
        if (current === undefined) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
          watchers.delete(plan.id);
          arm();
        }
      };
    },
    dispose() {
      unsubscribe();
      watchers.clear();
      dirty.clear();
      if (flushing !== null) clearImmediate(flushing);
      flushing = null;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
