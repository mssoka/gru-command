import { INTAKE_SOURCE_POLICY, freezeDecision, type Accepted, type IntakeApprovalService, type PlanApprovalRecords } from '../intake/approval.js';
import { validatePlan } from '../intake/planner.js';
import type { IntakeService } from '../intake/service.js';
import { INTAKE_MAX_AGGREGATE_BYTES } from '../intake/sources.js';
import { canonical, digest, IntakeError, type FrozenIntakeEntry, type Proposal, type Snapshot } from '../intake/types.js';
import type { PipelineService } from '../dispatch/pipeline.js';
import type { LedgerApi } from '../ledger/api.js';
import type { PipelineEntryRecord } from '../ledger/pipeline.js';
import { PlanError, type PlanBuildApproval, type PlanHandOver, type PlanView, type PlanViewQuestion } from '../ledger/plans.js';
import type { BlueprintDocument, BuildPlan } from './blueprint-doc.js';
import type { BuildApproved, BuildDropped, BuildHeistView, BuildLimit, BuildView, HandedOver, NewRepositoryView, RepoCreating } from './build-status-types.js';
import { NewRepoError, suggestRepoName, type NewRepoCheck, type NewRepoService, type NewRepoStep } from './new-repo.js';

import { notePartName, type PlanNote } from './notes.js';
import { buildHolds, joinNames, type BuildHold } from './build-plan.js';
import {
  alreadyWords,
  approvalEffect,
  approvalWords,
  BUILD_REFUSAL_WORDS,
  buildFactsOf,
  heldRefusal,
  isBodyRefusal,
  readApproveBody,
  replacedWords,
  versionChanges,
  type ApproveBody,
  type BuildFacts,
  type BuildHandover,
  type BuildViewFacts,
} from './build-rules.js';
import {
  BLUEPRINT_FILE_HEIST,
  BLUEPRINT_FILE_TITLE,
  blueprintFilePath,
  PLAN_BRIEFING_MAX_BYTES,
  planBuildCapture,
  planBuildIntakePlan,
  planEntryIdentity,
  planIntakeId,
  planVersionIdentities,
  renderPlanHeistBriefing,
  setUpHeistKey,
  type PlanBuildSource,
} from './build-slice.js';

/**
 * The owner approves a plan's build (#693 phase 3, docs/PLAN-ROOM.md, "From
 * the plan to the build"): `POST /api/plans/:id/build/approve`, and the
 * build view `GET /api/plans/:id/build` that says, before the press, what
 * an approval would do to each heist.
 *
 * What the owner approved last is what GC builds, each heist once, and
 * nothing waits for something that will never come:
 *
 * - The approval comes from the Plan page (`surface: "plan-room"`) and binds
 *   to what the owner read: the Blueprint version, the sha256 of its build
 *   plan, the heists ticked and the choice of the repository's copy.
 * - A heist is handed over when a minion would get the same heist and slice
 *   of the plan (`planEntryIdentity`). Ticking one handed over as it read
 *   before cancels that entry if it has not started and queues this
 *   version; the heists whose entries waited on it, or on one that failed,
 *   move onto the new entry. A heist the version dropped is cancelled if it
 *   has not started.
 * - An approval writes in one transaction, with no pipeline pass inside it:
 *   intake's records of it, the entries it queues and cancels, the plan's
 *   record of it, its line in the plan's conversation and its FEED row. All
 *   of it is written, or none: one an interruption cut off changed nothing
 *   and goes through when it is sent again. Everything it reads, renders
 *   and measures comes before (`PipelineService.atomically`).
 * - Each approval has an intake id of its own (`<planId>.<approvalId>`), and
 *   the plan's record of the newest approval keeps each heist's hand-over
 *   (`PlanHandOver`): what the view and the next approval read, however
 *   many approvals came before.
 * - The same approval sent again hands nothing over twice; an older one after
 *   a newer approval is refused. Approvals of one plan run one at a time; one
 *   that waited behind another is refused unless it is the same.
 */

export const BUILD_ERROR_STATUS = {
  build_owner_only: 403,
  planner_working: 409,
  build_no_repository: 409,
  build_not_ready: 409,
  build_stale: 409,
  build_changed: 409,
  build_selection: 409,
  build_held: 409,
  build_overtaken: 409,
  build_too_large: 413,
  build_interrupted: 503,
  build_refused: 409,
  build_repository: 409,
} as const;
export type BuildErrorCode = keyof typeof BUILD_ERROR_STATUS;

/** What the Plan page sends with an approval: GC's agents share the
 * instance token, so this field is what stops one that means well. It
 * stops mistakes, not a hostile holder of the token. The rules decide
 * (`build-rules.ts`): the body, each heist's tick, what an approval does
 * and the words; this module joins them to GC's records. */
export { BUILD_SURFACE } from './build-rules.js';
export type { BuildHandover } from './build-rules.js';

/** A refused approval: `code` for callers, the message for the owner, and
 * what it is about (`holds`, `changes`, `heists`) for the page. */
export class BuildHandoffError extends Error {
  readonly status: number;
  constructor(readonly code: BuildErrorCode, message: string, readonly details: Readonly<Record<string, unknown>> = {}, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'BuildHandoffError';
    this.status = status ?? BUILD_ERROR_STATUS[code];
  }
}

export interface BuildHandoffOptions {
  readonly ledger: Pick<LedgerApi,
    | 'getPlanView' | 'getPlanBlueprint' | 'planBuildSource' | 'recordPlanBuildApproval' | 'listPlanBuildApprovals' | 'planBuildState' | 'recordPlanNotice'
    | 'listApprovedIntakeReviews' | 'getJob'
    | 'recordPlanRepoCreated' | 'recordPlanRepoFailed' | 'latestPlanRepoFailure' | 'planRepoCreation'>;
  readonly intake: Pick<IntakeService, 'previewPlan' | 'workflow'>;
  readonly approval: Pick<IntakeApprovalService, 'preparePlan' | 'commitPlan'>;
  readonly pipeline: Pick<PipelineService, 'entry' | 'cancel' | 'assess' | 'atomically'>;
  /** The path of a managed repository, by its name; null when the name is
   * not one now. */
  readonly repoPath: (name: string) => string | null;
  /** The plan whose planner turn is running, or null. */
  readonly busy: () => string | null;
  /** A FEED row (routing `fyi`), posted once per id, inside the approval's
   * transaction: its listeners hear of it after the commit. */
  readonly notify: (row: { readonly id: string; readonly title: string }) => void;
  /** Who merges a pull request in a managed repository, by its name: GC
   * once Perkins passed it (`[merge.repos]` says "reviewed" and GC has not
   * stopped merging there), else the owner. Absent: the owner. */
  readonly mergedBy?: (repo: string) => 'owner' | 'gc';
  /** Creates the repository of a plan that has none, inside its approval
   * (src/plans/new-repo.ts). Without it such a plan can't be built. */
  readonly newRepo?: Pick<NewRepoService, 'check' | 'create'>;
  /** How long intake's preview of an approval may take; 60 s when absent. */
  readonly previewTimeoutMs?: number;
  readonly now?: () => Date;
}

export type {
  BuildApproved, BuildDropped, BuildHeistView, BuildLimit, BuildLimitKind, BuildView, HandedOver, NewRepositoryView, RepoCreating,
} from './build-status-types.js';

export interface BuildHandoff {
  view(planId: string): BuildView;
  /** The newest version's limits in words: what Margo reads in her turn and
   * in the answer to her Blueprint. Empty without a build plan. */
  limits(planId: string): readonly BuildLimit[];
  approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved>;
  /** Before the press, only reading: whether GC can create the plan's
   * repository under `name` (on `host`, or the one it would choose). */
  repository(planId: string, name: string, host: string | null): Promise<NewRepoCheck>;
  /** The entry an earlier approval of this plan handed over for heist `key`,
   * as intake froze it, with its pipeline row: what a follow-up names as the
   * work it changes (`builtOn`). The plan keeps, by heist, its newest
   * hand-over and the newest one that had started before it; any other
   * entry, or one of another heist or plan, gives null. */
  handedOverEntry(planId: string, key: string, entryId: string): { readonly entry: FrozenIntakeEntry; readonly row: PipelineEntryRecord } | null;
}

/** The notes the owner sent that Margo has not closed. A draft waits for
 * the owner, not for her. */
function waitingNotes(notes: readonly PlanNote[]): readonly PlanNote[] {
  return notes.filter((note) => note.status === 'sent');
}

/** sha256 of a build plan as GC stores it: what an approval binds to. */
export function buildPlanSha256(build: NonNullable<BlueprintDocument['build']>): string {
  return digest(JSON.stringify(build));
}

/** A failure the creation did not name, for the owner: the system's code
 * (EACCES, ENOSPC…) in words, never its message, which names paths. */
function unexpectedWords(name: string, error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  const why = code === 'EACCES' || code === 'EPERM'
    ? 'GC may not write in your workspace folder'
    : code === 'ENOSPC'
      ? 'the disk is full'
      : 'something went wrong on the computer GC runs on';
  return `GC couldn't create ${name}: ${why}. Try again; if it fails the same way, ask Gru about it in the chat.`;
}

/** The approval's body as the rules read it, or their refusal of it. */
function parseBody(body: Readonly<Record<string, unknown>>): ApproveBody {
  const read = readApproveBody(body);
  if (!isBodyRefusal(read)) return read;
  if (read.code === 'build_owner_only') throw new BuildHandoffError(read.code, read.words);
  throw new PlanError(read.code, read.words);
}

/** The approval id of a request: what the owner read and ticked, and the
 * approval it follows, so the same request again is the same approval and
 * the same ticks after another approval are a new one. */
function approvalIdOf(input: ApproveBody, after: string | null): string {
  return `v${input.revision}-${digest(canonical({ sha256: input.sha256, selected: [...input.selected].sort(), blueprintFile: input.blueprintFile, after })).slice(0, 16)}`;
}

function cardsOf(questions: readonly PlanViewQuestion[]): Parameters<typeof buildHolds>[1] {
  return questions.map((question) => ({ key: question.key, status: question.status, changedSinceBlueprint: question.changedSinceBlueprint }));
}

/** Refuses heists going now that a card holds (an open question, or an
 * answer given after the version), or a limit; and the copy over its
 * limit. Checked before the preview and again in the write, in the shared
 * rules' words (`heldRefusal`, the words the Blueprint page shows). */
function refuseHeld(doc: BlueprintDocument, questions: readonly PlanViewQuestion[], limits: readonly BuildLimit[], going: ReadonlySet<string>, titles: ReadonlyMap<string, string>, copy: boolean): void {
  const holds = buildHolds(doc, cardsOf(questions));
  const question = (key: string): string => questions.find((card) => card.key === key)?.card.question ?? key;
  const blocked = heldRefusal(holds, limits.filter((limit) => limit.kind !== 'blueprint' && limit.kind !== 'approval'), going, question, titles);
  const copyLimit = copy ? limits.find((limit) => limit.kind === 'blueprint') : undefined;
  if (blocked !== null || copyLimit !== undefined) {
    throw new BuildHandoffError('build_held', [blocked?.words ?? '', copyLimit === undefined ? '' : BUILD_REFUSAL_WORDS.copyHeld(copyLimit.words)].filter(Boolean).join(' '), {
      holds: holds.filter((hold) => hold.heists.some((key) => going.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => going.has(key)) })),
      limits: limits.filter((limit) => limit.heists.some((key) => going.has(key)) || limit === copyLimit),
    });
  }
}

/** Together, more than intake takes in one approval. */
const APPROVAL_TOO_LARGE = BUILD_REFUSAL_WORDS.approvalTooLarge();

/** What a version's approval is measured with: the workflow every
 * proposal names, and the repository's path (null while the plan has
 * none, when only the press can measure the approval as a whole). */
export interface Measure {
  readonly workflow: Proposal['workflow'];
  readonly repoPath: string | null;
}

/** What is too large to hand over in a version, the answers counted. The
 * approval of every heist that fits its own bound is measured by intake's
 * own freezeDecision, on a proposal that differs from the press's only in
 * ids of the same length: the press refuses exactly what this calls too
 * large. */
/** In a repository GC creates, one heist sets it up and every other heist
 * waits on it: until the version says so, every heist is held. */
function setUpLimit(source: PlanBuildSource): BuildLimit | null {
  const heists = source.document.build?.heists ?? [];
  if (!source.setUp || heists.length === 0 || setUpHeistKey(source) !== null) return null;
  const first = heists.filter((heist) => heist.after.length === 0).map((heist) => heist.title);
  const why = source.setUpBefore === 'failed'
    ? `${source.planName}'s repository isn't set up yet: the heist that set it up failed before it was merged`
    : source.setUpBefore === 'dropped'
      ? `${source.planName}'s repository isn't set up yet: the heist that set it up was dropped before it was merged`
      : `${source.planName}'s repository is new`;
  return {
    kind: 'setup',
    heists: heists.map((heist) => heist.key),
    words: `${why}, so one heist sets it up first (how it is tested, a first test and CI) and every other heist waits on it: now ${joinNames(first)} wait on nothing.`,
  };
}

/** What is too large to hand over in a version, the answers counted, and
 * what holds a new repository's build back. */
export function approvalLimits(source: PlanBuildSource, measure: Measure): readonly BuildLimit[] {
  const setUp = setUpLimit(source);
  const size = sizeLimitsOf(source, measure);
  return setUp === null ? size : [setUp, ...size];
}

/** What is too large to hand over in a version, the answers counted. */
function sizeLimitsOf(source: PlanBuildSource, measure: Measure): readonly BuildLimit[] {
  const capture = planBuildCapture(source);
  const keys = (source.document.build?.heists ?? []).map((heist) => heist.key);
  const titles = new Map((source.document.build?.heists ?? []).map((heist) => [heist.key, heist.title]));
  const answers = 'The answers are too long for a minion to read whole: fold them into the Blueprint.';
  const plain = capture.snapshots.filter((snapshot) => !snapshot.id.startsWith('decision-'));
  const raw = (snapshots: readonly Snapshot[]): number => snapshots.reduce((total, snapshot) => total + Buffer.byteLength(snapshot.raw), 0);
  if (raw(capture.snapshots) > INTAKE_MAX_AGGREGATE_BYTES) {
    return [raw(plain) <= INTAKE_MAX_AGGREGATE_BYTES
      ? { kind: 'answers', heists: keys, words: answers }
      : { kind: 'plan', heists: keys, words: 'The plan is too long to hand to the minions in one piece: shorten the Blueprint.' }];
  }
  // As intake's preview reads it, with stand-ins as long as the real ids.
  const plan = validatePlan(planBuildIntakePlan(source, capture), capture);
  const requestId = `v${source.revision}-${'0'.repeat(16)}`;
  const intakeId = planIntakeId(source.planId, requestId);
  const revisionId = '0'.repeat(64);
  const approval = { intakeId, requestId, revisionId, selected: plan.heists.map((heist) => heist.id).sort() };
  const render = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): string =>
    renderPlanHeistBriefing({ proposal: { snapshots: [...snapshots], workflow: measure.workflow }, heist, sourcePolicy: INTAKE_SOURCE_POLICY, approval });
  const bytes = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): number => Buffer.byteLength(render(snapshots, heist));
  const limits: BuildLimit[] = [];
  const byAnswers: string[] = [];
  const fit: string[] = [];
  for (const heist of plan.heists) {
    if (bytes(capture.snapshots, heist) <= PLAN_BRIEFING_MAX_BYTES) {
      fit.push(heist.id);
    } else if (heist.id === BLUEPRINT_FILE_HEIST) {
      limits.push({ kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' });
    } else if (bytes(plain, heist) <= PLAN_BRIEFING_MAX_BYTES) {
      byAnswers.push(heist.id);
    } else {
      limits.push({ kind: 'heist', heists: [heist.id], words: `“${titles.get(heist.id) ?? heist.id}” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.` });
    }
  }
  if (byAnswers.length > 0) limits.unshift({ kind: 'answers', heists: byAnswers, words: answers });
  if (measure.repoPath !== null && fit.length > 0) {
    const proposal: Proposal = {
      schemaVersion: 1, executable: false, projectKey: '0'.repeat(64), repoPath: measure.repoPath, intakeId, requestId, previousRequestId: null,
      workflow: measure.workflow, ...capture, plan, revisionId,
    };
    // A heist that does not fit stays out: what it waits on is accepted.
    const accepted: Accepted = new Map(plan.heists.filter((heist) => !fit.includes(heist.id)).map((heist) => [heist.id, { entryId: `intake-${revisionId}`, identity: revisionId }]));
    try {
      freezeDecision(proposal, { repoPath: measure.repoPath, intakeId, requestId, revisionId, expectedToken: revisionId, selected: fit }, 'approved', accepted);
    } catch (error) {
      if (!(error instanceof IntakeError && error.code === 'intake_output_bounds')) throw error;
      limits.push({ kind: 'approval', heists: [], words: APPROVAL_TOO_LARGE });
    }
  }
  return limits;
}

/** One hand-over of a heist as the plan keeps it, with its pipeline row. */
interface Handed extends PlanHandOver {
  readonly row: PipelineEntryRecord;
  /** Failed, cancelled, or its job binned. */
  readonly dead: boolean;
  /** Claimed by the pipeline (`admitting`) or admitted. */
  readonly started: boolean;
}

interface BuildState {
  /** The newest approval, or null before the first. */
  readonly newest: PlanBuildApproval | null;
  /** What the plan keeps of its hand-overs, oldest first. */
  readonly handed: readonly Handed[];
  /** By key: the newest hand-over. */
  readonly current: ReadonlyMap<string, Handed>;
}

const EMPTY_STATE: BuildState = { newest: null, handed: [], current: new Map() };

function waiting(item: Handed): boolean {
  return !item.dead && !item.started;
}

/** What an approval does, beyond the heists ticked. */
interface Effect {
  readonly ticked: readonly string[];
  /** Heists GC adds: their entries waited on one that goes again. */
  readonly moved: readonly string[];
  /** Intake's selection: ticked and moved, in the plan's order, the copy last. */
  readonly selection: readonly string[];
  readonly copy: boolean;
  /** Not-started entries it cancels. */
  readonly replace: readonly Handed[];
}

/** How long intake's preview of an approval may take before the approval
 * is given up, with nothing changed. It reads only GC's own records. */
const PREVIEW_TIMEOUT_MS = 60_000;

/** Lets the service do other work between the long steps of a press: a
 * timer, so its I/O and timers run too (an immediate can run straight
 * after an I/O callback). The transaction checks again whatever changed. */
const breathe = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

function overtaken(planName: string): BuildHandoffError {
  return new BuildHandoffError('build_overtaken', BUILD_REFUSAL_WORDS.overtaken(planName));
}

export function createBuildHandoff(options: BuildHandoffOptions): BuildHandoff {
  const { ledger } = options;
  const now = options.now ?? (() => new Date());
  /** One approval of a plan at a time. */
  const queues = new Map<string, Promise<unknown>>();
  /** The repositories GC is creating now, by plan. */
  const creating = new Map<string, RepoCreating>();

  function handedOf(item: PlanHandOver): Handed {
    const row = options.pipeline.entry(item.entryId);
    if (row === null) throw new BuildHandoffError('build_refused', BUILD_REFUSAL_WORDS.entryMissing(item.entryId), {}, 500);
    const dead = row.state === 'failed' || row.state === 'cancelled' || ledger.getJob(row.jobId ?? item.entryId)?.status === 'binned';
    return { ...item, row, dead, started: !dead && (row.state === 'admitting' || row.state === 'admitted') };
  }

  /** The plan's build as its newest approval left it: one record and the
   * rows of what it keeps, however many approvals came before. */
  function stateOf(planId: string): BuildState {
    const kept = ledger.planBuildState(planId);
    if (kept === null) return EMPTY_STATE;
    const handed = kept.handOvers.map(handedOf);
    return { newest: kept.approval, handed, current: new Map(handed.map((item) => [item.key, item])) };
  }

  function handoverOf(state: BuildState, identities: ReadonlyMap<string, string>, key: string): BuildHandover {
    const current = state.current.get(key);
    if (current === undefined) return 'new';
    if (current.dead) return 'failed';
    if (current.identity === identities.get(key)) return 'handed-over';
    return current.started ? 'started' : 'changed';
  }

  /** The not-started entries that wait on `entryId`, directly or not. */
  function waitingOn(state: BuildState, entryId: string): readonly Handed[] {
    const found: Handed[] = [];
    const reached = new Set([entryId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const item of state.handed) {
        if (!waiting(item) || reached.has(item.entryId) || !item.prerequisites.some((id) => reached.has(id))) continue;
        reached.add(item.entryId);
        found.push(item);
        grew = true;
      }
    }
    return found;
  }

  /** Heists whose not-started entries wait on `item`'s, but `key` itself:
   * an entry that started moves nothing. */
  function movesOf(state: BuildState, item: Handed | undefined, key: string): readonly string[] {
    return item === undefined || item.started ? [] : [...new Set(waitingOn(state, item.entryId).map((other) => other.key))].filter((other) => other !== key);
  }

  /** Each heist of the build plan against what was handed over: the view's
   * heists, which the rules read too. */
  function heistsOf(state: BuildState, build: BuildPlan, identities: ReadonlyMap<string, string>): readonly BuildHeistView[] {
    return build.heists.map((heist): BuildHeistView => {
      const current = state.current.get(heist.key);
      return {
        key: heist.key, title: heist.title, handover: handoverOf(state, identities, heist.key),
        entry: current === undefined ? null : { id: current.entryId, state: current.row.state, job: current.row.jobId === null ? null : ledger.getJob(current.row.jobId)?.status ?? null },
        moves: movesOf(state, current, heist.key),
      };
    });
  }

  /** The heists handed over that the build plan no longer has, alive. */
  function droppedOf(state: BuildState, build: BuildPlan): readonly BuildDropped[] {
    const inPlan = new Set(build.heists.map((heist) => heist.key));
    return [...state.current.values()]
      .filter((item) => item.key !== BLUEPRINT_FILE_HEIST && !inPlan.has(item.key) && !item.dead)
      .map((item) => ({ key: item.key, title: item.title, entryId: item.entryId, started: item.started, moves: movesOf(state, item, item.key) }));
  }

  /** The rules' facts of a plan's build now, read from what its view says
   * (`buildFactsOf`), as the page reads them. */
  function factsOf(planId: string, state: BuildState, build: BuildPlan, identities: ReadonlyMap<string, string>, holds: readonly BuildHold[], limits: readonly BuildLimit[]): BuildFacts {
    const read: BuildViewFacts = { heists: heistsOf(state, build, identities), dropped: droppedOf(state, build), holds, limits, approvals: ledger.listPlanBuildApprovals(planId) };
    return buildFactsOf(build, read, true);
  }

  /**
   * What an approval does, as the rules decide it (`approvalEffect`),
   * joined to the plan's entries: it cancels the not-started entries of
   * each heist that goes again (ticked or moved), of each the plan dropped,
   * and the copy's when the copy goes again. The rules' refusal, by name.
   */
  function effectOf(state: BuildState, facts: BuildFacts, identities: ReadonlyMap<string, string>, ticked: ReadonlySet<string>, copyWanted: boolean): Effect {
    const copy = copyWanted && handoverOf(state, identities, BLUEPRINT_FILE_HEIST) !== 'handed-over';
    const decided = approvalEffect(facts, ticked, copy);
    if (decided.refusal !== null) {
      throw new BuildHandoffError(decided.refusal.code, decided.refusal.words, decided.refusal.heists.length === 0 ? {} : { heists: decided.refusal.heists });
    }
    const goes = new Set([...decided.going, ...decided.cancels, ...(copy ? [BLUEPRINT_FILE_HEIST] : [])]);
    return {
      ticked: decided.ticked, moved: decided.moved,
      selection: [...decided.going, ...(copy ? [BLUEPRINT_FILE_HEIST] : [])],
      copy, replace: state.handed.filter((item) => waiting(item) && goes.has(item.key)),
    };
  }
  /** What the plan keeps after an approval, oldest first: by heist, the
   * newest hand-over, and the newest one that had started before it (what a
   * follow-up changes); a heist no longer in the plan only while its newest
   * hand-over is alive. */
  function keptAfter(state: BuildState, cancelled: ReadonlySet<string>, added: readonly PlanHandOver[], inPlan: ReadonlySet<string>): readonly PlanHandOver[] {
    const all = [
      ...state.handed.filter((item) => !cancelled.has(item.entryId)),
      ...added.map((item) => ({ ...item, dead: false, started: false })),
    ];
    const keep = new Set<string>();
    for (const key of new Set(all.map((item) => item.key))) {
      const own = all.filter((item) => item.key === key);
      const newest = own.at(-1)!;
      if (newest.dead && key !== BLUEPRINT_FILE_HEIST && !inPlan.has(key)) continue;
      keep.add(newest.entryId);
      const base = own.slice(0, -1).reverse().find((item) => item.started && !item.dead);
      if (base !== undefined) keep.add(base.entryId);
    }
    return all.filter((item) => keep.has(item.entryId)).map(({ key, title, entryId, identity, prerequisites, approvalId }) => ({ key, title, entryId, identity, prerequisites, approvalId }));
  }

  /** By heist, what earlier approvals handed over that still counts for
   * this one: the newest hand-over, alive and not replaced now. */
  function acceptedOf(state: BuildState, replace: readonly Handed[]): Accepted {
    const gone = new Set(replace.map((item) => item.entryId));
    return new Map([...state.current.values()].filter((item) => !item.dead && !gone.has(item.entryId)).map((item) => [item.key, { entryId: item.entryId, identity: item.identity }]));
  }

  /** The heists among `keys` whose newest entry the pipeline is starting
   * right now: it can still go back to waiting, so an approval that hands
   * them over again, or cancels them, waits until it has settled. */
  function startingNow(state: BuildState, keys: Iterable<string>, titles: ReadonlyMap<string, string>, revision: number): void {
    const starting = [...new Set(keys)].filter((key) => state.current.get(key)?.row.state === 'admitting');
    if (starting.length === 0) return;
    const names = starting.map((key) => (key === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_TITLE : titles.get(key) ?? state.current.get(key)!.title));
    throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.starting(names), { heists: starting, revision, changes: [] });
  }

  function repoOf(planId: string): { readonly name: string; readonly path: string } | null {
    const { plan } = ledger.getPlanView(planId);
    if (plan.repo === null) return null;
    const path = options.repoPath(plan.repo);
    return path === null ? null : { name: plan.repo, path };
  }

  function measureOf(planId: string): Measure {
    return { workflow: options.intake.workflow(), repoPath: repoOf(planId)?.path ?? null };
  }

  function view(planId: string): BuildView {
    const view = ledger.getPlanView(planId);
    const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
    const path = blueprintFilePath(view.plan.name, planId);
    const base = {
      planId,
      revision: view.blueprint?.revision ?? 0,
      shape: doc?.shape ?? null,
      sha256: doc?.build === null || doc === null ? null : buildPlanSha256(doc.build),
      repo: view.plan.repo,
      holds: doc === null ? [] : buildHolds(doc, cardsOf(view.questions)),
      approvals: ledger.listPlanBuildApprovals(planId),
      mergedBy: view.plan.repo === null ? 'owner' as const : options.mergedBy?.(view.plan.repo) ?? 'owner',
      notesWaiting: waitingNotes(view.notes).map((note) => ({ id: note.id, on: notePartName(note.on.part, note.on.key) })),
      newRepository: newRepositoryOf(planId, view.plan),
    };
    if (doc === null || doc.build === null) return { ...base, limits: [], heists: [], dropped: [], blueprintFile: { path, current: false } };
    const source = ledger.planBuildSource(planId, view.blueprint!.revision);
    const identities = planVersionIdentities(source);
    const state = stateOf(planId);
    return {
      ...base, limits: approvalLimits(source, measureOf(planId)), heists: heistsOf(state, doc.build, identities), dropped: droppedOf(state, doc.build),
      blueprintFile: { path, current: handoverOf(state, identities, BLUEPRINT_FILE_HEIST) === 'handed-over' },
    };
  }

  function newRepositoryOf(planId: string, plan: { readonly name: string; readonly repo: string | null }): NewRepositoryView | null {
    const created = ledger.planRepoCreation(planId);
    if (plan.repo !== null && created === null) return null;
    return { suggested: suggestRepoName(plan.name), creating: creating.get(planId) ?? null, failure: ledger.latestPlanRepoFailure(planId), created };
  }

  async function repository(planId: string, name: string, host: string | null): Promise<NewRepoCheck> {
    const { plan } = ledger.getPlanView(planId);
    if (plan.repo !== null) throw new BuildHandoffError('build_repository', `${plan.name} is built in ${plan.repo} already.`);
    if (options.newRepo === undefined) throw new BuildHandoffError('build_refused', 'this service does not create repositories', {}, 503);
    return options.newRepo.check({ planId, planName: plan.name, name, host });
  }

  /** Create the plan's repository, inside its approval: the step it is on
   * is in the build view while it runs; how it ended is in the ledger, a
   * failure in one line for the page and FOR YOU. */
  async function createRepository(planId: string, planName: string, approvalId: string, wanted: { readonly name: string; readonly host: string }): Promise<{ readonly name: string; readonly path: string }> {
    const service = options.newRepo;
    if (service === undefined) throw new BuildHandoffError('build_no_repository', `${planName} has no repository yet, and this service does not create repositories.`);
    const progress = (step: NewRepoStep): void => {
      creating.set(planId, { approvalId, name: wanted.name, host: wanted.host, step, startedAt: creating.get(planId)?.startedAt ?? now().toISOString() });
    };
    progress('check');
    try {
      const made = await service.create({ planId, planName, approvalId, name: wanted.name, host: wanted.host }, progress);
      ledger.recordPlanRepoCreated({ planId, approvalId, name: made.name, host: made.host, account: made.account, url: made.url, commit: made.commit, backup: made.backup, ci: made.ci }, now().toISOString());
    } catch (error) {
      if (error instanceof BuildHandoffError || error instanceof PlanError) throw error;
      const step = error instanceof NewRepoError ? error.step : creating.get(planId)?.step ?? 'check';
      // Anything else names no path: what the computer said, in a word.
      const words = error instanceof NewRepoError ? error.message : unexpectedWords(wanted.name, error);
      ledger.recordPlanRepoFailed({ planId, approvalId, name: wanted.name, host: wanted.host, step, words, stays: error instanceof NewRepoError ? error.stays : null });
      throw new BuildHandoffError('build_repository', words, { step, name: wanted.name, host: wanted.host });
    } finally {
      creating.delete(planId);
    }
    const path = options.repoPath(wanted.name);
    if (path === null) throw new BuildHandoffError('build_repository', `GC created ${wanted.name}, but does not manage it yet: try again.`, { step: 'manage', name: wanted.name, host: wanted.host });
    return { name: wanted.name, path };
  }

  /** Refuses while the plan is not as the owner read it: Margo's turn
   * runs, a newer version was written, or a note the owner sent waits for
   * her. Checked before the preview and again inside the transaction; the
   * view it read is returned. */
  function stillAsRead(planId: string, revision: number): PlanView {
    notBusy();
    const view = ledger.getPlanView(planId);
    if (view.plan.status === 'archived') throw new PlanError('plan_archived', `plan "${view.plan.name}" is archived and takes no more changes`);
    const latest = view.blueprint?.revision ?? 0;
    if (latest !== revision) {
      throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.newVersion(latest), { revision: latest, changes: [] });
    }
    const waiting = waitingNotes(view.notes);
    if (waiting.length > 0) {
      throw new BuildHandoffError('build_not_ready', BUILD_REFUSAL_WORDS.notesWaiting(waiting.map((note) => ({ id: note.id, on: notePartName(note.on.part, note.on.key) }))), { notes: waiting.map((note) => note.id) });
    }
    return view;
  }

  function limits(planId: string): readonly BuildLimit[] {
    const view = ledger.getPlanView(planId);
    if (view.blueprint?.format !== 2 || view.blueprint.document.build === null) return [];
    return approvalLimits(ledger.planBuildSource(planId, view.blueprint.revision), measureOf(planId));
  }

  /** Heists an approval queued, with the pipeline's view of each. */
  function handedOver(items: readonly { readonly key: string; readonly title: string; readonly entryId: string }[], titles: ReadonlyMap<string, string> = new Map()): readonly HandedOver[] {
    // The states as the pipeline sees them, not as they were queued.
    const seen = options.pipeline.assess(items.map((item) => item.entryId));
    return items.map((item) => {
      const state = seen.get(item.entryId);
      if (state === undefined) throw new Error(`the pipeline has no entry ${item.entryId} for ${item.key}`);
      return { key: item.key, title: item.key === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_TITLE : titles.get(item.key) ?? item.title, entryId: item.entryId, state };
    });
  }

  /** Cancel what an approval leaves behind, each only if it has not
   * started (the pipeline refuses one that has), in the plan's order and
   * the copy last. */
  function cancel(planName: string, items: readonly Handed[], keys: readonly string[]): readonly { readonly key: string; readonly title: string; readonly entryId: string }[] {
    const place = (key: string): number => (key === BLUEPRINT_FILE_HEIST ? keys.length + 1 : keys.includes(key) ? keys.indexOf(key) : keys.length);
    return [...items].sort((left, right) => place(left.key) - place(right.key)).map((item) => {
      options.pipeline.cancel(item.entryId, replacedWords(planName), { by: 'plan-room' });
      return { key: item.key, title: item.title, entryId: item.entryId };
    });
  }
  /** The approval's words (the rules'): the FEED row and the line in the
   * plan's conversation, so an approval the owner did not make is seen. */
  function wordsOf(planName: string, handed: readonly HandedOver[], cancelled: readonly { readonly key: string; readonly title: string }[], failedAgain: readonly string[]): string {
    const heists = handed.filter((item) => item.key !== BLUEPRINT_FILE_HEIST);
    return approvalWords(planName, heists, heists.length < handed.length, cancelled.filter((item) => item.key !== BLUEPRINT_FILE_HEIST), failedAgain);
  }
  async function approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved> {
    const input = parseBody(body);
    ledger.getPlanView(planId);
    const seen = ledger.planBuildState(planId)?.approval.approvalId ?? null;
    const previous = queues.get(planId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => approveNow(planId, input, seen));
    queues.set(planId, run);
    try {
      return await run;
    } finally {
      if (queues.get(planId) === run) queues.delete(planId);
    }
  }
  /** No planner turn runs, for any plan: Margo holds the page's token. */
  function notBusy(): void {
    const busy = options.busy();
    if (busy === null) return;
    let name = 'a plan';
    try { name = ledger.getPlanView(busy).plan.name; } catch { /* the busy plan's name is a courtesy */ }
    throw new BuildHandoffError('planner_working', BUILD_REFUSAL_WORDS.plannerWorking(name));
  }

  async function approveNow(planId: string, input: ApproveBody, seen: string | null): Promise<BuildApproved> {
    notBusy();
    const view = ledger.getPlanView(planId);
    const { plan } = view;
    if (plan.status === 'archived') throw new PlanError('plan_archived', `plan "${plan.name}" is archived and takes no more changes`);
    // A plan without a repository gets one in its approval, once every
    // other check has passed: the owner names it on the page.
    const wanted = plan.repo === null ? input.repository : null;
    if (plan.repo === null && wanted === null) {
      throw new BuildHandoffError('build_no_repository', BUILD_REFUSAL_WORDS.noRepository(plan.name));
    }
    if (plan.repo !== null && input.repository !== null && input.repository.name !== plan.repo) {
      throw new BuildHandoffError('build_overtaken', `${plan.name} is built in ${plan.repo} now: read the plan again, then approve what is left.`);
    }
    let repo = plan.repo === null ? null : repoOf(planId);
    if (plan.repo !== null && repo === null) throw new BuildHandoffError('build_no_repository', BUILD_REFUSAL_WORDS.notManaged(plan.name, plan.repo));
    const state = stateOf(planId);
    const newest = state.newest;
    // The same approval again: the newest one, with the same version,
    // sha256, ticks and copy choice. While none of its heists failed, it
    // went through already (even after Margo wrote a newer version).
    if (newest !== null && newest.approvalId === approvalIdOf(input, newest.after) && !state.handed.some((item) => item.approvalId === newest.approvalId && item.dead)) {
      const own = state.handed.filter((item) => item.approvalId === newest.approvalId);
      return { approval: newest, handedOver: handedOver(own), cancelled: [], again: true, words: alreadyWords(plan.name) };
    }
    const same = newest !== null && newest.approvalId === approvalIdOf(input, newest.after);
    if (seen !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
    const approvalId = approvalIdOf(input, newest?.approvalId ?? null);
    if (newest !== null && newest.revision > input.revision) throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.newerApproved(), { revision: view.blueprint?.revision ?? input.revision, changes: [] });

    if (view.blueprint === null) throw new BuildHandoffError('build_not_ready', BUILD_REFUSAL_WORDS.noBlueprint(plan.name));
    const latest = view.blueprint.revision;
    if (input.revision > latest) throw new PlanError('plan_invalid', BUILD_REFUSAL_WORDS.noVersion(plan.name, input.revision, latest));
    if (input.revision < latest) {
      const read = ledger.getPlanBlueprint(planId, input.revision);
      const newestDoc = view.blueprint;
      const changed = read.format === 2 && newestDoc.format === 2 ? versionChanges(read.document, newestDoc.document) : { words: 'the Blueprint changed', changes: [] };
      throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.stale(input.revision, latest, changed.words), { revision: latest, changes: changed.changes });
    }
    const doc = view.blueprint.format === 2 ? view.blueprint.document : null;
    if (doc?.shape !== 'agreed') throw new BuildHandoffError('build_not_ready', BUILD_REFUSAL_WORDS.draft(plan.name, latest));
    // An agreed version carries its build plan; one agreed before GC kept
    // build plans has none.
    if (doc.build === null) throw new BuildHandoffError('build_not_ready', BUILD_REFUSAL_WORDS.noBuildPlan(plan.name, latest));
    stillAsRead(planId, latest);
    if (buildPlanSha256(doc.build) !== input.sha256) throw new BuildHandoffError('build_changed', BUILD_REFUSAL_WORDS.changed(latest));
    const build = doc.build;
    const keys = build.heists.map((heist) => heist.key);
    const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
    const unknown = input.selected.filter((key) => !titles.has(key));
    if (unknown.length > 0) throw new PlanError('plan_invalid', BUILD_REFUSAL_WORDS.unknownHeists(latest, unknown));

    const source = ledger.planBuildSource(planId, latest);
    const identities = planVersionIdentities(source);
    const handover = (key: string): BuildHandover => handoverOf(state, identities, key);
    // The same approval sent again after some of its heists failed hands
    // those over again; the rest of it stands.
    const ticked = new Set(same ? input.selected.filter((key) => handover(key) !== 'handed-over') : input.selected);
    // What holds a heist back: an open question, or an answer given after
    // this version, that a step of the heists it holds rests on; or more of
    // the plan than a minion can read whole.
    let limits = approvalLimits(source, { workflow: options.intake.workflow(), repoPath: repo?.path ?? null });
    // A ticked heist the pipeline is starting right now may go back to
    // waiting: look again in a moment, before the rules call it started.
    startingNow(state, ticked, titles, latest);
    // The rules decide what the approval does, or refuse it by name: a
    // heist handed over as it reads now, or started; one that would wait on
    // what never comes; what a heist waits for left out; nothing to do.
    const holds = buildHolds(doc, cardsOf(view.questions));
    const planned = effectOf(state, factsOf(planId, state, build, identities, holds, limits), identities, ticked, input.blueprintFile);
    const going = new Set([...planned.ticked, ...planned.moved]);
    refuseHeld(doc, view.questions, limits, going, titles, planned.copy);
    // In a repository GC creates, the copy of the Blueprint waits on the set-up too.
    const setUp = setUpHeistKey(source);
    if (planned.copy && setUp !== null && !going.has(setUp) && handover(setUp) !== 'handed-over') {
      const name = titles.get(setUp)!;
      throw new BuildHandoffError('build_selection', `The copy of the Blueprint waits on ${name}: tick ${name} too, or leave the copy out for now.`, { heists: [setUp] });
    }
    const failedAgain = planned.ticked.filter((key) => handover(key) === 'failed').map((key) => titles.get(key)!);
    // Heists GC hands over again, and the copy: one the pipeline is starting
    // right now is named, and the rest can go without it.
    const handsOver = [...planned.ticked, ...planned.moved, ...(planned.copy ? [BLUEPRINT_FILE_HEIST] : [])];
    startingNow(state, handsOver, titles, latest);
    const accepted = acceptedOf(state, planned.replace);
    if (repo === null) {
      repo = await createRepository(planId, plan.name, approvalId, wanted!);
      limits = approvalLimits(source, { workflow: options.intake.workflow(), repoPath: repo.path });
      refuseHeld(doc, view.questions, limits, going, titles, planned.copy);
    }

    // Read, render and measure first: intake's preview, its records of the
    // approval with every briefing, and what the plan keeps of each.
    let records: PlanApprovalRecords | null = null;
    let added: readonly PlanHandOver[] = [];
    if (planned.selection.length > 0) {
      await breathe();
      const intakeId = planIntakeId(planId, approvalId);
      const capture = planBuildCapture(source);
      let proposal: Awaited<ReturnType<IntakeService['previewPlan']>>;
      try {
        proposal = await within(options.intake.previewPlan({ repoPath: repo.path, intakeId, requestId: approvalId, source: { kind: 'plan', planId, revision: latest }, plan: planBuildIntakePlan(source, capture) }), plan.name);
      } catch (error) {
        if (error instanceof IntakeError && (error.code === 'intake_output_bounds' || error.code === 'intake_aggregate_bounds')) {
          throw new BuildHandoffError('build_too_large', BUILD_REFUSAL_WORDS.planTooLarge(plan.name));
        }
        throw refused(error);
      }
      await breathe();
      try {
        records = options.approval.preparePlan({ repoPath: repo.path, intakeId, requestId: approvalId, revisionId: proposal.revisionId, expectedToken: null, selected: planned.selection }, accepted);
      } catch (error) {
        if (error instanceof IntakeError && error.code === 'intake_output_bounds') {
          throw new BuildHandoffError('build_too_large', APPROVAL_TOO_LARGE);
        }
        throw refused(error);
      }
      const { approved } = records;
      added = approved.selected.map((key, index) => {
        const entry = approved.entries[index]!;
        return { key, title: entry.title, entryId: entry.id, identity: planEntryIdentity(entry.briefing), prerequisites: entry.prerequisites.map((prerequisite) => prerequisite.id), approvalId };
      });
    }
    await breathe();
    const prepared = records;
    const inPlan = new Set(keys);
    const fingerprint = (effect: Effect, given: Accepted): string => canonical({
      ticked: effect.ticked, moved: effect.moved, selection: effect.selection, copy: effect.copy,
      replace: effect.replace.map((item) => item.entryId), accepted: [...given].map(([key, item]) => [key, item.entryId]),
    });

    // Then write it all at once, with no pipeline pass in between: what it
    // cancels cannot start meanwhile, and what it queues waits for the commit.
    // A refusal passes through; any other failure, the commit's own
    // included, rolls all of it back unheard.
    try {
      return options.pipeline.atomically((): BuildApproved => {
        const fresh = stillAsRead(planId, latest);
        // The repository as the preview read it, and the cards as they are
        // now: an answer given meanwhile holds its heists as it would have.
        const repoNow = repoOf(planId);
        if (repoNow === null) throw new BuildHandoffError('build_no_repository', BUILD_REFUSAL_WORDS.notManaged(plan.name, repo.name));
        if (repoNow.name !== repo.name || repoNow.path !== repo.path) {
          throw new BuildHandoffError('build_no_repository', BUILD_REFUSAL_WORDS.repositoryChanged(plan.name));
        }
        refuseHeld(doc, fresh.questions, limits, going, titles, planned.copy);
        const now = stateOf(planId);
        if ((now.newest?.approvalId ?? null) !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
        startingNow(now, [...handsOver, ...planned.replace.map((item) => item.key)], titles, latest);
        let effect: Effect;
        try {
          effect = effectOf(now, factsOf(planId, now, build, identities, buildHolds(doc, cardsOf(fresh.questions)), limits), identities, ticked, input.blueprintFile);
        } catch (error) {
          // The rules took these ticks before the preview: what refuses them
          // now moved in the queue meanwhile, as the owner did not read it.
          if (!(error instanceof BuildHandoffError && error.code === 'build_selection')) throw error;
          const heists = (error.details['heists'] as readonly string[] | undefined) ?? [];
          throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.queueMoved(heists.map((key) => titles.get(key) ?? key)), { heists, revision: latest, changes: [] });
        }
        const goingNow = new Set([...effect.ticked, ...effect.moved]);
        if (effect.copy && setUp !== null && !goingNow.has(setUp) && handoverOf(now, identities, setUp) !== 'handed-over') {
          const name = titles.get(setUp)!;
          throw new BuildHandoffError('build_selection', `The copy of the Blueprint waits on ${name}: tick ${name} too, or leave the copy out for now.`, { heists: [setUp] });
        }
        if (fingerprint(effect, acceptedOf(now, effect.replace)) !== fingerprint(planned, accepted)) {
          const moved = new Set([...planned.replace, ...effect.replace].filter((item) => !planned.replace.some((other) => other.entryId === item.entryId) || !effect.replace.some((other) => other.entryId === item.entryId)).map((item) => item.key));
          throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.queueMoved([...moved].map((key) => titles.get(key) ?? key)), { heists: [...moved], revision: latest, changes: [] });
        }
        if (prepared !== null) options.approval.commitPlan(prepared);
        const cancelled = cancel(plan.name, planned.replace, keys);
        const approval = ledger.recordPlanBuildApproval({
          approvalId, planId, revision: latest, sha256: input.sha256, selected: planned.ticked, moved: planned.moved,
          cancelled: [...new Set(cancelled.map((item) => item.key))], blueprintFile: planned.copy, repo: repo.name, after: newest?.approvalId ?? null,
          handOvers: keptAfter(now, new Set(cancelled.map((item) => item.entryId)), added, inPlan),
        });
        const handed = handedOver(added, titles);
        const words = wordsOf(plan.name, handed, cancelled.map((item) => ({ key: item.key, title: titles.get(item.key) ?? item.title })), failedAgain);
        ledger.recordPlanNotice(planId, words);
        options.notify({ id: `plan-build-approved-${planId}-${approvalId}`, title: words });
        return { approval, handedOver: handed, cancelled, again: false, words };
      });
    } catch (error) {
      throw interrupted(error, plan.name);
    }
  }

  /** A preview that takes longer than its limit gives the approval up, with
   * nothing changed; a later answer from it is not used. */
  async function within<T>(work: Promise<T>, planName: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new BuildHandoffError('build_interrupted', BUILD_REFUSAL_WORDS.previewTooSlow(planName))), options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS);
    });
    try {
      return await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  function handedOverEntry(planId: string, key: string, entryId: string): { readonly entry: FrozenIntakeEntry; readonly row: PipelineEntryRecord } | null {
    const item = ledger.planBuildState(planId)?.handOvers.find((candidate) => candidate.key === key && candidate.entryId === entryId);
    if (item === undefined) return null;
    const row = options.pipeline.entry(entryId);
    if (row === null) return null;
    const record = ledger.listApprovedIntakeReviews(row.repoPath, planIntakeId(planId, item.approvalId))[0];
    const index = record?.entries.findIndex((entry) => entry.id === entryId) ?? -1;
    if (record === undefined || index < 0 || record.selected[index] !== key) return null;
    return { entry: record.entries[index]!, row };
  }

  return { view, limits, approve, repository, handedOverEntry };
}

/** A write of an approval's transaction that failed: all of it rolled
 * back, so the same approval goes through when it is sent again. */
function interrupted(error: unknown, planName: string): unknown {
  if (error instanceof BuildHandoffError || (error instanceof PlanError && error.code === 'plan_archived')) return error;
  if (error instanceof PlanError && error.code === 'build_approved_since') return overtaken(planName);
  return new BuildHandoffError('build_interrupted', BUILD_REFUSAL_WORDS.interrupted(), {}, undefined, error);
}

/** An intake refusal: its words and status under one code. Anything else
 * is GC's own failure. */
function refused(error: unknown): unknown {
  if (error instanceof IntakeError) return new BuildHandoffError('build_refused', error.message, { intake: error.code }, error.status);
  return error;
}
