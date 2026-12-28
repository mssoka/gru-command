import { ownerReadyRow, readBranchEvidence, readOwnerEvidence } from '../board/owner-actions.js';
import { isGitHubRemote, isGitLabRemote } from '../dispatch/review-path.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from '../dispatch/gitlab-poll.js';
import { GITLAB_MR_OBSERVED_EVENT, readGitLabMrObservation } from '../review-inputs/ci-evidence.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { IntakeReviewRecord } from '../intake/types.js';
import type { JobSummary, LedgerApi } from '../ledger/api.js';
import type { PipelineEntryStatus } from '../ledger/pipeline.js';
import { isJobTerminal } from '../ledger/states.js';
import type { PlanBuildState, PlanHandOver, PlanRecord, PlanRepoCreated } from '../ledger/plans.js';
import { loadBundledWorkflowRuntime } from '../workflows/runtime.js';
import type { BlueprintDocument, BuildHeistProfileName, BuildPlan } from './blueprint-doc.js';
import { BUILD_HEIST_PROFILES } from './profile-names.js';
import { JOB_TASK_PROFILE_EVENT, parseTaskProfileEvent } from '../game-dev.js';
import type { ResolvedTaskProfile } from '../task-profiles.js';
import { approvalLimits, type LimitContext } from './build-handoff.js';
import { buildHolds, type BuildCardRef, type BuildHold } from './build-plan.js';
import { agreeStanding, buildFactsOf, canApprove, type BuildViewFacts } from './build-rules.js';
import { buildStatus, UNREADABLE_STATUS, UNMANAGED_REMEDY, type HandedOverHeist, type HoldActor, type JobReview } from './build-status.js';
import { droppedNewest, handOverDead, takeOutHeistId, takenOutKey, type BuildHeistChange, type BuildLimit, type BuildStatus, type BuildSummary } from './build-status-types.js';
import { BLUEPRINT_FILE_HEIST, applyHeistProfiles, planEntryIdentity, planIntakeId, planVersionIdentities, sameHeistIdentity, setUpHeistKey, type PlanBuildSource } from './build-slice.js';
import { SET_UP_CI_SILENT_MS, setUpCiNotRunWords, setUpCiReason, setUpCiWords } from './new-repo.js';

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
 *   (`planVersionIdentities`): read once per new version and its answers,
 *   then kept (the answers are the cards' status and whether an answer is
 *   newer than the version, and for a repository GC created, how its heists
 *   ended: its set-up rule ends with the set-up's merge);
 * - the pipeline entries and their jobs: one statement each for every plan
 *   asked about;
 * - the owner's approvable answer (`canApprove` of the shared rules): its
 *   cards, holds and limits are kept per version and answers, and its
 *   standing is read from the entries and jobs above;
 * - the owner's agreeable answer (`agreeStanding` of the shared rules,
 *   #808): read only for a plan whose newest version is a draft that
 *   carries a build plan, and kept per version, answers, the plan's own
 *   events (each one with the plan's id, as the bus carries it: a note, a
 *   picture, an approval, archiving) and its heists' jobs' status (the
 *   set-up's merge); without a bus it is read each time;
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
  | 'planBuildStatesOf' | 'planBuildCardsOf' | 'planConflictRaisers' | 'planConflictHeld' | 'listApprovedIntakeReviews' | 'listPlanBuildApprovals' | 'getPlanBlueprint' | 'planBuildSource'
  | 'pipelineEntryStatuses' | 'jobsByIds' | 'latestJobEventSeqs' | 'latestJobEventsOfKind' | 'latestEventByPayloadField'
  | 'listRounds' | 'latestRoundEvent' | 'workRevisionState' | 'latestJobEvent' | 'listPlans' | 'planRepoCreationsOf'
  | 'iterateJobVerificationCompleted' | 'planBlueprintAgreeable'>;

/** A plan as the reader needs it. */
export type BuildStatusPlan = Pick<PlanRecord, 'id' | 'name' | 'repo' | 'blueprintRevision' | 'game'>;

/** A game plan: the owner marked it a game, or its repository is a game
 * repository. */
function isGamePlan(plan: BuildStatusPlan, isGameRepo: ((repo: string) => boolean) | undefined): boolean {
  return plan.game === true || (plan.repo !== null && isGameRepo?.(plan.repo) === true);
}

export interface BuildStatusReaderOptions {
  readonly ledger: BuildStatusLedger;
  /** The path of a managed repository, by its name; null when it is not one now. */
  readonly repoPath: (name: string) => string | null;
  /** Where intake keeps the records of a repository GC no longer manages
   * (`<workspace>/<name>`); null, or absent, when GC can't tell. */
  readonly recordsPath?: (name: string) => string | null;
  /**
   * Until when this head of this job counts as merged or being merged (by GC
   * itself, #702, or by the owner's MERGE), or null when it does not: such a heist is `merging`, never "ready
   * for you to merge". The seam for src/dispatch/auto-merge.ts's
   * `autoMergeHeadUntil(ledger, jobId, sha, now)`, the answer FOR YOU's
   * `autoMergeHasHead` gives; absent, no heist is `merging`.
   */
  readonly mergesItself?: (jobId: string, sha: string, now: number) => number | null;
  /** The workflow every proposal names, as intake reads it (`IntakeService.workflow`),
   * for the plan's limits: absent, GC's bundled workflow is used. */
  readonly workflow?: () => { readonly id: string; readonly sha256: string };
  /** Explicit game-dev repository mode; absent = all software. */
  readonly isGameRepo?: (repo: string) => boolean;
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
  /** True when the plan's repository is an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The heist's chosen game-dev task profile, when any. */
  readonly profile?: string;
  /** The job's recorded resolved task profile, once the job is dispatched. */
  readonly taskProfile?: ResolvedTaskProfile;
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
  /** The cards' status and whether each answer is newer than the version. */
  readonly answers: string;
  readonly document: BlueprintDocument | null;
  readonly identities: ReadonlyMap<string, string>;
  readonly source: PlanBuildSource | null;
  readonly overridesKey: string;
  /** How the heists of a repository GC created ended (`setUpEndsOf`). */
  readonly setUp: string;
}

/** What the shared rules need that only changes with the version and the
 * answers: the cards that hold heists back, and the version's limits. */
interface Rules {
  readonly signature: string;
  readonly holds: readonly BuildHold[];
  readonly limits: readonly BuildLimit[];
}

type Workflow = { readonly id: string; readonly sha256: string };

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
function briefingHeist(briefing: string, entryId: string): { readonly identity: string; readonly title: string; readonly covers: readonly string[]; readonly revision: number; readonly profile?: string } {
  const parsed = JSON.parse(briefing) as {
    readonly heist?: unknown;
    readonly plan?: { readonly version?: unknown; readonly requirements?: unknown; readonly takeOut?: { readonly built?: { readonly requirements?: unknown } } };
  };
  const heist = parsed.heist as { readonly title?: unknown; readonly profile?: unknown } | undefined;
  const version = parsed.plan?.version;
  // A take-out's slice has no requirements of its own; the work it removes
  // carries them, so the dropped heist shows what it built.
  const requirements = Array.isArray(parsed.plan?.requirements) ? parsed.plan.requirements : parsed.plan?.takeOut?.built?.requirements;
  if (heist === undefined || typeof heist.title !== 'string' || typeof version !== 'number' || !Array.isArray(requirements)) {
    throw new Error(`build status: the briefing of pipeline entry "${entryId}" is not a plan heist's`);
  }
  const covers = requirements.map((requirement) => (requirement as { readonly id?: unknown }).id);
  if (!covers.every((id): id is string => typeof id === 'string')) throw new Error(`build status: the briefing of pipeline entry "${entryId}" names a requirement without an id`);
  const profile = typeof heist.profile === 'string' && (BUILD_HEIST_PROFILES as readonly string[]).includes(heist.profile) ? heist.profile : undefined;
  return { identity: planEntryIdentity(briefing), title: heist.title, covers, revision: version, ...(profile === undefined ? {} : { profile }) };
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
      const takenOut = takenOutKey(key);
      const baseKey = takenOut ?? key;
      const known = out.get(entry.id);
      if (known !== undefined && known.key !== baseKey) throw new Error(`build status: plan "${planId}"'s approval ${approvalId} lists pipeline entry "${entry.id}" for both "${known.key}" and "${baseKey}"`);
      const read = briefingHeist(entry.briefing, entry.id);
      // A take-out is a change of the dropped heist: it shows under that
      // heist's key and name, with its take-out briefing still carrying the
      // work it removes.
      let title = read.title;
      if (takenOut !== null) {
        try {
          const parsed = JSON.parse(entry.briefing) as { readonly plan?: { readonly takeOut?: { readonly built?: { readonly title?: unknown } } } };
          if (typeof parsed.plan?.takeOut?.built?.title === 'string') title = parsed.plan.takeOut.built.title;
        } catch { /* the briefing was parsed above */ }
      }
      out.set(entry.id, {
        key: baseKey, ...read, title, entryId: entry.id, approvalId, unmanaged: null, unreadable: null,
        briefing: entry.briefing, prerequisites: entry.prerequisites.map((prerequisite) => prerequisite.id), ...(takenOut === null ? {} : { takeOut: true }),
      });
    });
  }
  return out;
}

/** The answers the rules read: each card's status, and whether its answer
 * is newer than the version. */
function answersOf(cards: readonly BuildCardRef[]): string {
  return cards.map((card) => {
    const board = card.card?.board;
    return `${card.key}\u0000${card.status}\u0000${card.changedSinceBlueprint ? '1' : '0'}` +
      (board === undefined ? '' : `\u0000${board.releases.join(',')}\u0000${board.answer ?? ''}`);
  }).join('\u0001');
}

/** The build view's facts as the shared rules read them (`BuildViewFacts`),
 * from the plan's kept hand-overs, entries and jobs, the same way the
 * hand-off's view builds them. Null when an entry the plan keeps is gone:
 * GC can't vouch for an answer then. */
function viewFactsOf(
  state: PlanBuildState | null,
  build: BuildPlan,
  identities: ReadonlyMap<string, string>,
  entries: ReadonlyMap<string, PipelineEntryStatus>,
  jobs: ReadonlyMap<string, JobSummary>,
  holds: readonly BuildHold[],
  limits: readonly BuildLimit[],
): BuildViewFacts | null {
  interface Standing {
    readonly item: PlanHandOver;
    readonly row: PipelineEntryStatus;
    readonly dead: boolean;
    readonly started: boolean;
  }
  const handed: Standing[] = [];
  for (const item of state?.handOvers ?? []) {
    if (item.key === BLUEPRINT_FILE_HEIST) continue;
    const row = entries.get(item.entryId);
    if (row === undefined) return null;
    const job = row.jobId === null ? undefined : jobs.get(row.jobId);
    const dead = handOverDead(row.state, job?.status);
    const started = !dead && (row.state === 'admitting' || row.state === 'admitted');
    handed.push({ item, row, dead, started });
  }
  const entriesOf = (key: string): readonly Standing[] => handed.filter((standing) => standing.item.key === key);
  const baseOf = (key: string): Standing | undefined => [...entriesOf(key)].reverse().find((standing) => !standing.dead && standing.started);
  const jobOf = (standing: Standing): string | null => (standing.row.jobId === null ? null : jobs.get(standing.row.jobId)?.status ?? null);
  const waitingOn = (entryId: string): Standing[] => {
    const found: Standing[] = [];
    const reached = new Set([entryId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const standing of handed) {
        if (standing.dead || standing.started || reached.has(standing.item.entryId) || !standing.item.prerequisites.some((id) => reached.has(id))) continue;
        reached.add(standing.item.entryId);
        found.push(standing);
        grew = true;
      }
    }
    return found;
  };
  const movesOf = (key: string): readonly string[] => {
    const names: string[] = [];
    for (const standing of entriesOf(key)) {
      for (const other of waitingOn(standing.item.entryId)) if (other.item.key !== key && !names.includes(other.item.key)) names.push(other.item.key);
    }
    return names;
  };
  const handover = (key: string): string => {
    const own = entriesOf(key);
    if (own.length === 0) return 'new';
    const newest = own.at(-1)!;
    if (newest.dead) return 'failed';
    if (!newest.started) {
      const base = own.slice(0, -1).reverse().find((standing) => newest.item.prerequisites.includes(standing.item.entryId));
      if (base !== undefined && base.dead) return 'failed';
    }
    if (sameHeistIdentity(identities, key, newest.item.identity)) return 'handed-over';
    return newest.started ? 'started' : 'changed';
  };
  const inPlan = new Set(build.heists.map((heist) => heist.key));
  const heists = build.heists.map((heist) => {
    const newest = entriesOf(heist.key).at(-1);
    const base = baseOf(heist.key);
    return {
      key: heist.key, handover: handover(heist.key),
      entry: newest === undefined ? null : { job: jobOf(newest) },
      base: base === undefined ? null : { job: jobOf(base), ...(base.item.takeOut === true ? { takeOut: true as const } : {}) },
      changes: [] as readonly BuildHeistChange[],
      moves: movesOf(heist.key),
    };
  });
  const dropped = [...new Set(handed.map((standing) => standing.item.key))]
    .filter((key) => !inPlan.has(key))
    .flatMap((key) => {
      const newest = droppedNewest(entriesOf(key), (standing) => standing.item);
      if (newest === undefined) return [];
      if (newest.item.takeOut === true && jobOf(newest) === 'merged') return [];
      // Dropped again after its take-out started: nothing of it stands.
      const started = baseOf(key);
      const base = started?.item.takeOut === true && newest.item.takeOut !== true ? undefined : started;
      const chosen = base ?? newest;
      return [{ key, title: chosen.item.title, started: base !== undefined, moves: movesOf(key), sameWork: [] as readonly string[], takeOut: newest.item.takeOut === true, changeWaits: base !== undefined && entriesOf(key).some((standing) => !standing.dead && !standing.started && standing.item.takeOut !== true) }];
    });
  return { heists, dropped, holds, limits, approvals: state === null ? [] : [state.approval] };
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
  const rulesCache = new Map<string, Rules>();
  /** Each draft's agreeable answer, by plan, with what it was read for. */
  const agreeCache = new Map<string, { readonly signature: string; readonly agreeable: boolean }>();
  /** By plan id: how many of the plan's own events the bus has carried, so
   * a kept agreeable answer is read again after any of them. */
  const planEvents = new Map<string, number>();
  let workflowCache: Workflow | null = null;
  const workflow = (): Workflow => {
    if (workflowCache !== null) return workflowCache;
    if (options.workflow !== undefined) {
      workflowCache = options.workflow();
      return workflowCache;
    }
    const runtime = loadBundledWorkflowRuntime();
    workflowCache = { id: runtime.id, sha256: runtime.contentSha256 };
    return workflowCache;
  };
  const gateCache = new Map<string, Gate>();
  const holdCache = new Map<string, { readonly reason: string; readonly by: HoldActor }>();
  /** The error each plan GC can't read last logged, so a poll logs it once. */
  const failing = new Map<string, string>();
  /** The same for a draft whose agree read fails (`agreeableOf`). */
  const agreeFailing = new Map<string, string>();

  /**
   * What the plan keeps of its hand-overs, as its newest approval left them
   * (by heist, the newest, the newest that had started before it and the
   * newest merged), each as intake took it. A plan's repository never changes, so all its
   * approvals' records are under that repository's path.
   */
  function handedOver(plan: BuildStatusPlan, state: PlanBuildState | null): readonly HandedOverHeist[] {
    if (state === null) return [];
    const repo = state.approval.repo;
    const managed = options.repoPath(repo);
    const path = managed ?? options.recordsPath?.(repo) ?? null;
    const signature = `${state.approval.approvalId}@${path ?? ''}:${managed === null ? 'unmanaged' : 'managed'}:${state.handOvers.map((item) => `${item.key}=${item.identity}`).join('|')}`;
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
        // The amendment's identity overlay (plan.build-amended) on the kept
        // hand-over is what the newest version compares against.
        const current = { ...found, identity: item.identity };
        return managed === null ? { ...current, unmanaged: repo } : current;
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

  /** The newest version's document, its heists' identities, and its source
   * for the limits: kept per revision and answers, since the writer's known
   * answers (`knew`) can change without a new revision, and per `setUp`
   * (`setUpEndsOf`), since a new repository's set-up rule ends with it. */
  function version(plan: BuildStatusPlan, answers: string, overrides: Readonly<Record<string, BuildHeistProfileName>>, setUp: string): Version {
    const overridesKey = JSON.stringify(Object.entries(overrides).sort(([left], [right]) => left.localeCompare(right)));
    const cached = versionCache.get(plan.id);
    if (cached?.revision === plan.blueprintRevision && cached.answers === answers && cached.overridesKey === overridesKey && cached.setUp === setUp) return cached;
    let document: BlueprintDocument | null = null;
    if (plan.blueprintRevision > 0) {
      const blueprint = ledger.getPlanBlueprint(plan.id, plan.blueprintRevision);
      document = blueprint.format === 2 ? blueprint.document : null;
    }
    let identities: ReadonlyMap<string, string> = new Map();
    let source: PlanBuildSource | null = null;
    if (document?.build != null) {
      // The same identities the hand-off compares: a heist reads the same
      // exactly when a minion would get the same heist and slice.
      source = applyHeistProfiles(ledger.planBuildSource(plan.id, plan.blueprintRevision), overrides);
      identities = planVersionIdentities(source).without(BLUEPRINT_FILE_HEIST);
    }
    const read = { revision: plan.blueprintRevision, answers, document, identities, source, overridesKey, setUp };
    versionCache.set(plan.id, read);
    return read;
  }

  /** What the shared rules need that changes only with the version, the
   * answers and the started work a change builds on: the cards' holds and
   * the version's limits, kept per plan. */
  function rulesFor(plan: BuildStatusPlan, newest: Version, path: string, cards: readonly BuildCardRef[], context: LimitContext): Rules {
    const gameDev = isGamePlan(plan, options.isGameRepo);
    const bases = [...context.builtBefore?.entries() ?? []].map(([key, briefing]) => `${key}=${briefing.length}`).join(',');
    const signature = `${newest.revision}\u0000${newest.answers}\u0000${newest.overridesKey}\u0000${newest.setUp}\u0000${path}\u0000${context.approvalId ?? ''}\u0000${bases}\u0000${(context.takeOuts ?? []).map((item) => item.key).join(',')}\u0000${gameDev ? 'game' : 'software'}`;
    const cached = rulesCache.get(plan.id);
    if (cached?.signature === signature) return cached;
    const document = newest.document;
    if (document === null || newest.source === null) throw new Error(`build status: plan "${plan.id}" has no build plan to measure`);
    const read = {
      signature,
      holds: buildHolds(document, cards),
      limits: approvalLimits(newest.source, { workflow: workflow(), repoPath: path }, { ...context, gameDev }),
    };
    rulesCache.set(plan.id, read);
    return read;
  }

  /** The started bases a change builds on, with their frozen briefings, for
   * measuring a version's follow-ups and take-outs. */
  function limitContextOf(
    state: PlanBuildState | null,
    handed: readonly HandedOverHeist[],
    build: BuildPlan,
    entries: ReadonlyMap<string, PipelineEntryStatus>,
    jobs: ReadonlyMap<string, JobSummary>,
  ): LimitContext {
    if (state === null) return {};
    interface Start {
      readonly item: PlanHandOver;
      readonly started: boolean;
      readonly dead: boolean;
      readonly newest: boolean;
    }
    const starts: Start[] = state.handOvers.filter((item) => item.key !== BLUEPRINT_FILE_HEIST).map((item) => {
      const row = entries.get(item.entryId);
      const job = row?.jobId === null || row === undefined ? undefined : jobs.get(row.jobId);
      const dead = row === undefined || handOverDead(row.state, job?.status);
      return { item, dead, started: !dead && (row.state === 'admitting' || row.state === 'admitted'), newest: false };
    });
    const lastOf = new Map<string, string>();
    for (const start of starts) lastOf.set(start.item.key, start.item.entryId);
    for (const start of starts) if (lastOf.get(start.item.key) === start.item.entryId) starts[starts.indexOf(start)] = { ...start, newest: true };
    const latestBase = (key: string): PlanHandOver | undefined => [...starts].reverse().find((start) => start.item.key === key && start.started)?.item;
    const briefingOf = (item: PlanHandOver): string | undefined => handed.find((heist) => heist.key === item.key && heist.entryId === item.entryId)?.briefing;
    const inPlan = new Set(build.heists.map((heist) => heist.key));
    const builtBefore = new Map<string, string>();
    for (const heist of build.heists) {
      const base = latestBase(heist.key);
      const briefing = base === undefined ? undefined : briefingOf(base);
      if (briefing !== undefined) builtBefore.set(heist.key, briefing);
    }
    const takeOuts: { readonly key: string; readonly title: string }[] = [];
    for (const key of [...new Set(starts.map((start) => start.item.key))]) {
      if (inPlan.has(key)) continue;
      const newest = droppedNewest(starts.filter((start) => start.item.key === key), (start) => start.item);
      if (newest === undefined || newest.item.takeOut === true) continue;
      const base = latestBase(key);
      if (base === undefined || base.takeOut === true) continue;
      const briefing = briefingOf(base);
      if (briefing !== undefined) builtBefore.set(takeOutHeistId(key), briefing);
      takeOuts.push({ key, title: base.title });
    }
    return { builtBefore, takeOuts, approvalId: state.approval.approvalId };
  }

  /** Whether the owner has something to approve of the plan's build now, by
   * the one shared rule (`canApprove`, src/plans/build-rules.ts). */
  function approvableOf(
    plan: BuildStatusPlan,
    state: PlanBuildState | null,
    handed: readonly HandedOverHeist[],
    newest: Version,
    cards: readonly BuildCardRef[],
    entries: ReadonlyMap<string, PipelineEntryStatus>,
    jobs: ReadonlyMap<string, JobSummary>,
  ): boolean {
    const document = newest.document;
    const build = document?.build ?? null;
    if (document === null || build === null) return false;
    const agreed = document.shape === 'agreed';
    const path = plan.repo === null ? null : options.repoPath(plan.repo);
    const repo = path !== null;
    // canApprove says no without an agreed Blueprint or a repository; do not
    // measure the plan's limits when they cannot change the answer.
    if (!agreed || !repo || path === null) return false;
    const context = limitContextOf(state, handed, build, entries, jobs);
    const rules = rulesFor(plan, newest, path, cards, context);
    const view = viewFactsOf(state, build, newest.identities, entries, jobs, rules.holds, rules.limits);
    if (view === null) return false;
    return canApprove(buildFactsOf(build, view, true), { agreed, repo });
  }

  /** Whether the owner can agree the newest version on the Plan page now,
   * by the one shared answer (`agreeStanding`, the build view's
   * `agree.ready`). Only a draft that carries a build plan is read: an
   * agreed version has nothing to agree, and a draft with no build plan
   * can't be agreed (`agree_no_build_plan`), so neither costs a parse. */
  function agreeableOf(
    plan: BuildStatusPlan,
    newest: Version,
    handed: readonly HandedOverHeist[],
    entries: ReadonlyMap<string, PipelineEntryStatus>,
    jobs: ReadonlyMap<string, JobSummary>,
  ): boolean {
    if (newest.document?.shape !== 'drafting' || newest.document.build === null) return false;
    const gameDev = isGamePlan(plan, options.isGameRepo);
    const jobStates = handed.map((heist) => {
      const jobId = heist.entryId === null ? null : entries.get(heist.entryId)?.jobId ?? null;
      return `${heist.key}\u0000${jobId === null ? '' : jobs.get(jobId)?.status ?? ''}`;
    }).join('\u0001');
    const signature = `${newest.revision}\u0000${newest.answers}\u0000${planEvents.get(plan.id) ?? 0}\u0000${jobStates}\u0000${gameDev ? 'game' : 'software'}`;
    const cached = options.bus === undefined ? undefined : agreeCache.get(plan.id);
    if (cached?.signature === signature) return cached.agreeable;
    let agreeable: boolean;
    try {
      agreeable = agreeStanding(ledger.planBlueprintAgreeable(plan.id, { gameDev })).kind === 'ready';
    } catch (error) {
      // A side check on the newest draft never takes the plan's build down:
      // its heists still read, and the draft is not offered. The build
      // view's own agree read fails loud for it. The false is not kept, so
      // the next read tries again; each cause is logged once.
      const message = error instanceof Error ? error.message : String(error);
      if (agreeFailing.get(plan.id) !== message) {
        agreeFailing.set(plan.id, message);
        options.log?.('error', 'build status: GC can\'t tell whether the newest draft can be agreed', { plan_id: plan.id, plan_name: plan.name, revision: newest.revision, error: message });
      }
      return false;
    }
    agreeFailing.delete(plan.id);
    if (options.bus !== undefined) agreeCache.set(plan.id, { signature, agreeable });
    return agreeable;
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
        // A row that rests on "no checks run" lapses with its proof unless
        // GC reads the head again (a new read is a new event anyway).
        const lapses = row?.noChecks === undefined ? Number.NaN : Date.parse(row.noChecks.validUntil) + 1;
        const until = Math.min(
          Number.isFinite(observedAt) ? observedAt + GITLAB_EVIDENCE_MAX_AGE_MS : Number.POSITIVE_INFINITY,
          Number.isFinite(lapses) ? lapses : Number.POSITIVE_INFINITY,
        );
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

  /** How each heist of a plan GC created a repository for ended, which is
   * all that can change its set-up rule (`planSetUp`) under one version: it
   * stays the same while heists only move along. Empty for any other plan. */
  function setUpEndsOf(
    created: PlanRepoCreated | undefined,
    heists: readonly HandedOverHeist[],
    entries: ReadonlyMap<string, PipelineEntryStatus>,
    jobs: ReadonlyMap<string, JobSummary>,
  ): string {
    if (created === undefined) return '';
    return heists.flatMap((heist) => {
      const entry = heist.entryId === null ? undefined : entries.get(heist.entryId);
      if (entry === undefined) return [];
      const job = entry.jobId === null ? undefined : jobs.get(entry.jobId)?.status;
      const end = job !== undefined && isJobTerminal(job) ? job : entry.state === 'failed' || entry.state === 'cancelled' ? entry.state : null;
      return end === null ? [] : [`${heist.entryId}=${end}`];
    }).join(',');
  }

  /** The set-up heist's card note about CI for a plan GC created a repository
   * for: the host's reason a job never started, what GC read of the
   * repository's CI settings when it made it, or that CI has not run yet
   * after a while. Null without one. */
  function setUpCiOf(
    created: PlanRepoCreated | undefined,
    document: BlueprintDocument | null,
    heists: readonly HandedOverHeist[],
    entries: ReadonlyMap<string, PipelineEntryStatus>,
    jobs: ReadonlyMap<string, JobSummary>,
  ): { readonly key: string; readonly ciNote: string | null } | null {
    if (created === undefined || document?.build == null) return null;
    const key = setUpHeistKey({ setUp: true, document });
    if (key === null) return null;
    const heist = [...heists].reverse().find((item) => item.key === key);
    const entry = heist === undefined || heist.entryId === null ? undefined : entries.get(heist.entryId);
    const job = entry === undefined || entry.jobId === null ? undefined : jobs.get(entry.jobId);
    // Once the set-up is merged there is nothing more to say about its CI:
    // no stale note, and no record read on every status refresh.
    if (job?.status === 'merged') return { key, ciNote: null };
    const kind = isGitHubRemote(created.host) ? 'github' : isGitLabRemote(created.host) ? 'gitlab' : null;
    const full = `${created.owner}/${created.name}`;
    let observed = false;
    const evidence: string[] = [];
    if (kind !== null && job !== undefined && job.prUrl !== null) {
      if (kind === 'github') {
        const ci = readBranchEvidence(ledger, job.id)?.state.ci ?? null;
        if (ci !== null) {
          observed = true;
          if (ci.status === 'failed') {
            for (const failure of ci.failures) if (failure.annotation !== undefined && failure.annotation !== null && failure.annotation !== '') evidence.push(failure.annotation);
          }
        }
      } else {
        const observedEvent = ledger.latestJobEvent(job.id, GITLAB_MR_OBSERVED_EVENT);
        // A later read failure leaves the last observation standing (a
        // read failure never erases what the host already said).
        observed = observedEvent !== null;
        const pipeline = observedEvent === null ? null : readGitLabMrObservation(observedEvent.payload)?.headPipeline ?? null;
        if (pipeline !== null) {
          if (pipeline.failureReason !== undefined && pipeline.failureReason !== null) evidence.push(pipeline.failureReason);
          if (pipeline.failureReasons !== undefined) evidence.push(...pipeline.failureReasons);
        }
      }
    }
    const reason = kind === null ? null : setUpCiReason(kind, evidence);
    if (kind !== null && reason !== null) return { key, ciNote: setUpCiWords(kind, created.host, full, reason) };
    if (created.ci !== null) return { key, ciNote: created.ci };
    if (kind !== null && job !== undefined && job.prUrl !== null && !observed && (job.status === 'in-review' || job.status === 'delivered')) {
      const updated = Date.parse(job.updatedAt);
      if (Number.isFinite(updated) && now() - updated >= SET_UP_CI_SILENT_MS) return { key, ciNote: setUpCiNotRunWords(kind, created.host, full) };
    }
    return { key, ciNote: null };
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
    const creations = plans.length === 0 ? new Map<string, PlanRepoCreated>() : ledger.planRepoCreationsOf(plans.map((plan) => plan.id));
    const cardsByPlan: ReadonlyMap<string, readonly BuildCardRef[]> = plans.length === 0 ? new Map() : ledger.planBuildCardsOf(plans.map((plan) => plan.id));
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
    // Jobs held for a plan conflict: archiving their plan bins them.
    const conflictHeld = new Set([...jobs.values()].filter((job) => job.status === 'blocked' && ledger.planConflictHeld(job.id)).map((job) => job.id));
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
        const cards = cardsByPlan.get(plan.id) ?? [];
        const state = states.get(plan.id) ?? null;
        const newest = version(plan, answersOf(cards), state?.approval.revision === plan.blueprintRevision ? state.approval.profileOverrides as Readonly<Record<string, BuildHeistProfileName>> ?? {} : {}, setUpEndsOf(creations.get(plan.id), heists, entries, jobs));
        const approvable = approvableOf(plan, state, heists, newest, cards, entries, jobs);
        const agreeable = agreeableOf(plan, newest, heists, entries, jobs);
        const amend = new Set(ledger.planConflictRaisers(plan.id).map((raiser) => raiser.heistKey));
        const setUp = setUpCiOf(creations.get(plan.id), newest.document, heists, entries, jobs);
        const status = buildStatus({
          revision: newest.revision, document: newest.document, identities: newest.identities, handedOver: heists,
          entries, jobs, holds: held, review: review.answers, approvable, agreeable, amend, conflictHeld, ...(setUp === null ? {} : { setUp }),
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
    return status === null ? '' : `${status.summary.unreadable}\u0001${status.summary.approvable === true ? '1' : '0'}\u0001${status.summary.agreeable === true ? '1' : '0'}\u0001${status.heists.map((heist) => `${heist.key}\u0000${heist.state}\u0000${heist.words}\u0000${heist.changed ?? ''}`).join('\u0001')}`;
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
    const planId = event.kind.startsWith('plan.') ? (event.payload as { planId?: unknown } | null)?.planId : undefined;
    if (typeof planId === 'string') planEvents.set(planId, (planEvents.get(planId) ?? 0) + 1);
    if (watchers.size === 0) return;
    const ids = eventIds(event);
    // A new approval or version of a watched plan changes which heists and
    // entries it has.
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
      const gameJobIds: string[] = [];
      for (const plan of plans) {
        const { status, handed, jobs: keys } = statuses.get(plan.id)!;
        const document = versionCache.get(plan.id)?.document ?? null;
        const game = isGamePlan(plan, options.isGameRepo);
        const planned = new Map((document?.build?.heists ?? []).map((heist) => [heist.key, heist]));
        // Each job finds its plan through its own entry, whichever approval
        // made it: the work as approved and a change beside it alike.
        for (const [jobId, key] of keys) {
          const last = [...handed].reverse().find((candidate) => candidate.key === key);
          const plannedHeist = planned.get(key);
          const title = plannedHeist?.title ?? last?.title ?? key;
          const requirements = status?.heists.find((heist) => heist.key === key)?.requirements ?? last?.covers ?? [];
          const profile = last?.profile ?? plannedHeist?.profile;
          jobs.set(jobId, {
            planId: plan.id, planName: plan.name, key, title, requirements,
            ...(game ? { gameDev: true as const } : {}),
            ...(profile === undefined ? {} : { profile }),
          });
          if (game) gameJobIds.push(jobId);
        }
      }
      if (gameJobIds.length > 0) {
        const events = ledger.latestJobEventsOfKind(JOB_TASK_PROFILE_EVENT, gameJobIds);
        for (const [jobId, event] of events) {
          const job = jobs.get(jobId);
          if (job === undefined || job.gameDev !== true) continue;
          const taskProfile = parseTaskProfileEvent(event.payload, jobId);
          jobs.set(jobId, { ...job, taskProfile });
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
