import { INTAKE_SOURCE_POLICY, freezeDecision, type Accepted, type IntakeApprovalService, type PlanApprovalRecords } from '../intake/approval.js';
import { validatePlan } from '../intake/planner.js';
import type { IntakeService } from '../intake/service.js';
import { INTAKE_MAX_AGGREGATE_BYTES } from '../intake/sources.js';
import { canonical, digest, IntakeError, type FrozenIntakeEntry, type Proposal, type Snapshot } from '../intake/types.js';
import type { PipelineService } from '../dispatch/pipeline.js';
import type { LedgerApi } from '../ledger/api.js';
import type { PipelineEntryRecord } from '../ledger/pipeline.js';
import { PlanError, type PlanBuildApproval, type PlanHandOver, type PlanView, type PlanViewQuestion } from '../ledger/plans.js';
import type { BlueprintDocument, BuildHeist } from './blueprint-doc.js';
import { notePartName, type PlanNote } from './notes.js';
import { buildHolds, holdWords, joinNames, type BuildHold } from './build-plan.js';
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
} as const;
export type BuildErrorCode = keyof typeof BUILD_ERROR_STATUS;

/** What the Plan page sends with an approval: GC's agents share the
 * instance token, so this field is what stops one that means well. It
 * stops mistakes, not a hostile holder of the token. */
export const BUILD_SURFACE = 'plan-room';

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
    | 'listApprovedIntakeReviews' | 'getJob'>;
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
  /** How long intake's preview of an approval may take; 60 s when absent. */
  readonly previewTimeoutMs?: number;
}

/** How a heist of the newest version stands against what was handed over,
 * on the whole slice a minion gets. */
export type BuildHandover = 'new' | 'handed-over' | 'changed' | 'started' | 'failed';

export interface BuildHeistView {
  readonly key: string;
  readonly title: string;
  readonly handover: BuildHandover;
  /** Its current pipeline entry, or null. */
  readonly entry: { readonly id: string; readonly state: PipelineEntryRecord['state']; readonly job: string | null } | null;
  /** Heists whose not-started entries wait on that entry: ticking a
   * `changed` or `failed` heist moves them onto its new one. */
  readonly moves: readonly string[];
}

/** A heist handed over before that the newest version no longer has. */
export interface BuildDropped {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** Not started: the next approval cancels it. Started: it finishes. */
  readonly started: boolean;
}

export type BuildLimitKind = 'answers' | 'heist' | 'blueprint' | 'plan' | 'approval';

/** Something too large to hand over, in words the owner and Margo read.
 * The approval refuses a ticked heist a limit names; `approval` holds
 * nothing and asks for an approval in parts. */
export interface BuildLimit {
  readonly kind: BuildLimitKind;
  readonly heists: readonly string[];
  readonly words: string;
}

/** What the build view says of a plan (`GET /api/plans/:id/build`). */
export interface BuildView {
  readonly planId: string;
  /** The newest Blueprint version; 0 when there is none. */
  readonly revision: number;
  readonly shape: 'drafting' | 'agreed' | null;
  /** The sha256 an approval of this version sends; null with no build plan. */
  readonly sha256: string | null;
  readonly repo: string | null;
  /** What holds heists back now. */
  readonly holds: readonly BuildHold[];
  readonly limits: readonly BuildLimit[];
  readonly heists: readonly BuildHeistView[];
  readonly dropped: readonly BuildDropped[];
  /** Where GC puts the copy of the plan in the repository, and whether the
   * copy handed over already reads as this version. */
  readonly blueprintFile: { readonly path: string; readonly current: boolean };
  readonly approvals: readonly PlanBuildApproval[];
  /** The notes the owner sent that Margo has not closed, with what each is
   * on: while one waits, nothing of the plan is approved. */
  readonly notesWaiting: readonly { readonly id: string; readonly on: string }[];
}

/** A heist the approval handed over, with its pipeline entry. */
export interface HandedOver {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** The pipeline entry's state once the pipeline has looked at it
   * (`ready`: it can start now; `waiting`: on others); null while intake
   * holds it but the pipeline does not yet (an interrupted approval). */
  readonly state: string | null;
}

export interface BuildApproved {
  readonly approval: PlanBuildApproval;
  readonly handedOver: readonly HandedOver[];
  /** Entries this approval cancelled before they started. */
  readonly cancelled: readonly { readonly key: string; readonly title: string; readonly entryId: string }[];
  /** True when this was the same approval sent again. */
  readonly again: boolean;
  /** What the FEED row and the plan's conversation say. */
  readonly words: string;
}

export interface BuildHandoff {
  view(planId: string): BuildView;
  /** The newest version's limits in words: what Margo reads in her turn and
   * in the answer to her Blueprint. Empty without a build plan. */
  limits(planId: string): readonly BuildLimit[];
  approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved>;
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


interface ApproveBody {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly blueprintFile: boolean;
}

const BODY_FIELDS = ['surface', 'revision', 'sha256', 'selected', 'blueprintFile'];

function parseBody(body: Readonly<Record<string, unknown>>): ApproveBody {
  if (body['surface'] !== BUILD_SURFACE) {
    throw new BuildHandoffError('build_owner_only', 'Only the owner approves a build plan, on the Plan page. Tell them it is ready.');
  }
  const unknown = Object.keys(body).find((key) => !BODY_FIELDS.includes(key));
  if (unknown !== undefined) throw new PlanError('plan_invalid', `the body has an unknown field "${unknown}" (allowed: ${BODY_FIELDS.join(', ')})`);
  const { revision, sha256, selected, blueprintFile } = body;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new PlanError('plan_invalid', 'revision is the Blueprint version you read, a whole number from 1');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw new PlanError('plan_invalid', 'sha256 is the build plan\'s sha256 as the build view gives it: 64 lowercase hex digits');
  if (!Array.isArray(selected) || selected.some((key) => typeof key !== 'string') || new Set(selected).size !== selected.length) {
    throw new PlanError('plan_invalid', 'selected lists the heists you ticked, by key, each once');
  }
  if (typeof blueprintFile !== 'boolean') throw new PlanError('plan_invalid', 'blueprintFile says whether GC puts a copy of the plan in the repository: true or false');
  return { revision, sha256, selected: selected as string[], blueprintFile };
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

/** What changed between the version the owner read and the newest, heist by
 * heist: in the owner's words, and as a list. */
function changesBetween(before: BlueprintDocument, after: BlueprintDocument): { readonly words: string; readonly changes: readonly { readonly key: string; readonly title: string; readonly change: 'new' | 'changed' | 'removed' }[] } {
  const old = new Map((before.build?.heists ?? []).map((heist) => [heist.key, heist]));
  const words = (doc: BlueprintDocument, heist: BuildHeist): string => canonical([heist, heist.covers.map((id) => doc.requirements.find((requirement) => requirement.id === id)?.text ?? null)]);
  const changes: { key: string; title: string; change: 'new' | 'changed' | 'removed' }[] = [];
  for (const heist of after.build?.heists ?? []) {
    const was = old.get(heist.key);
    if (was === undefined) changes.push({ key: heist.key, title: heist.title, change: 'new' });
    else if (words(before, was) !== words(after, heist)) changes.push({ key: heist.key, title: heist.title, change: 'changed' });
  }
  const now = new Set((after.build?.heists ?? []).map((heist) => heist.key));
  for (const heist of before.build?.heists ?? []) if (!now.has(heist.key)) changes.push({ key: heist.key, title: heist.title, change: 'removed' });
  const said = (change: 'new' | 'changed' | 'removed', verb: string): string[] => {
    const titles = changes.filter((item) => item.change === change).map((item) => item.title);
    return titles.length === 0 ? [] : [`${joinNames(titles)} ${titles.length === 1 ? verb.split('|')[0] : verb.split('|')[1]}`];
  };
  const parts = [...said('changed', 'changed|changed'), ...said('new', 'is new|are new'), ...said('removed', 'is gone|are gone')];
  const how = (before.sections.how ?? '') !== (after.sections.how ?? '');
  return {
    words: parts.length > 0
      ? `${parts.join('; ')}${how ? '; How it is built changed' : ''}`
      : how ? 'How it is built changed' : 'its build plan reads the same, but other parts of the Blueprint changed',
    changes,
  };
}

/** A repository the plan names that GC manages no more. */
function notManaged(planName: string, repoName: string): string {
  return `${planName}'s repository, ${repoName}, is not one GC manages now, so its build can't start.`;
}

/** Refuses heists going now that a card holds (an open question, or an
 * answer given after the version), or a limit; and the copy over its
 * limit. Checked before the preview and again in the write, in the same
 * words. */
function refuseHeld(doc: BlueprintDocument, questions: readonly PlanViewQuestion[], limits: readonly BuildLimit[], going: ReadonlySet<string>, titles: ReadonlyMap<string, string>, copy: boolean): void {
  const holds = buildHolds(doc, cardsOf(questions));
  const blocked = heldWords(holds, limits.filter((limit) => limit.kind !== 'blueprint' && limit.kind !== 'approval'), going, questions, titles);
  const copyLimit = copy ? limits.find((limit) => limit.kind === 'blueprint') : undefined;
  if (blocked.held.length > 0 || copyLimit !== undefined) {
    throw new BuildHandoffError('build_held', [blocked.sentence, copyLimit === undefined ? '' : `${copyLimit.words} Untick the copy to approve without it.`].filter(Boolean).join(' '), {
      holds: holds.filter((hold) => hold.heists.some((key) => going.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => going.has(key)) })),
      limits: limits.filter((limit) => limit.heists.some((key) => going.has(key)) || limit === copyLimit),
    });
  }
}

/** The holds and limits that touch the heists in the approval, in the
 * words the Blueprint page shows (`holdWords`), and the rest that can go. */
function heldWords(holds: readonly BuildHold[], limits: readonly BuildLimit[], ticked: ReadonlySet<string>, questions: readonly PlanViewQuestion[], titles: ReadonlyMap<string, string>): { readonly sentence: string; readonly held: readonly string[] } {
  const said: string[] = [];
  const held = new Set<string>();
  for (const hold of holds) {
    const keys = hold.heists.filter((key) => ticked.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => held.add(key));
    const words = holdWords(hold, questions.find((card) => card.key === hold.key)?.card.question ?? hold.key, titles);
    said.push(`${words.lead} ${words.why}`);
  }
  for (const limit of limits) {
    const keys = limit.heists.filter((key) => ticked.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => held.add(key));
    said.push(limit.words);
  }
  const order = [...titles.keys()].filter((key) => held.has(key));
  const rest = held.size > 0 && held.size < ticked.size ? ` Untick ${joinNames(order.map((key) => titles.get(key) ?? key))} to approve the rest now.` : '';
  return { sentence: `${said.join(' ')}${rest}`, held: order };
}

/** Together, more than intake takes in one approval. */
const APPROVAL_TOO_LARGE = 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.';

/** What a version's approval is measured with: the workflow every
 * proposal names, and the repository's path (null while the plan has
 * none, when only the press can measure the approval as a whole). */
interface Measure {
  readonly workflow: Proposal['workflow'];
  readonly repoPath: string | null;
}

/** What is too large to hand over in a version, the answers counted. The
 * approval of every heist that fits its own bound is measured by intake's
 * own freezeDecision, on a proposal that differs from the press's only in
 * ids of the same length: the press refuses exactly what this calls too
 * large. */
function limitsOf(source: PlanBuildSource, measure: Measure): readonly BuildLimit[] {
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
  return new BuildHandoffError('build_overtaken', `Another approval of ${planName} went through a moment ago: read the plan again, then approve what is left.`);
}

export function createBuildHandoff(options: BuildHandoffOptions): BuildHandoff {
  const { ledger } = options;
  /** One approval of a plan at a time. */
  const queues = new Map<string, Promise<unknown>>();

  function handedOf(item: PlanHandOver): Handed {
    const row = options.pipeline.entry(item.entryId);
    if (row === null) throw new BuildHandoffError('build_refused', `GC's record of this plan's build names an entry its queue does not have (${item.entryId.slice(0, 80)}), so it hands nothing over from this plan. Tell Gru.`, {}, 500);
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

  /**
   * What an approval of `keys`'s version does: the entries it cancels
   * (ticked heists' and dropped heists' entries that have not started, and
   * the not-started entries that wait on what goes again), and the heists
   * it moves. A heist whose entry would wait on what never comes and that
   * cannot move as it is (it reads otherwise now) is refused by name.
   */
  function effectOf(state: BuildState, keys: readonly string[], titles: ReadonlyMap<string, string>, identities: ReadonlyMap<string, string>, ticked: ReadonlySet<string>, copyWanted: boolean): Effect {
    const inPlan = new Set(keys);
    const copy = copyWanted && handoverOf(state, identities, BLUEPRINT_FILE_HEIST) !== 'handed-over';
    const again = (key: string): boolean => ticked.has(key) || (key === BLUEPRINT_FILE_HEIST && copy);
    const dropped = (key: string): boolean => key !== BLUEPRINT_FILE_HEIST && !inPlan.has(key);
    const replace = new Set<Handed>();
    // Entries that never come once this approval is the newest.
    const gone = new Map<string, Handed>();
    for (const item of state.handed) {
      if (item.started) continue;
      if (again(item.key)) {
        if (waiting(item)) replace.add(item);
        gone.set(item.entryId, item);
      } else if (dropped(item.key) && waiting(item)) {
        replace.add(item);
        gone.set(item.entryId, item);
      }
    }
    const moved = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const item of state.handed) {
        if (!waiting(item) || replace.has(item)) continue;
        const on = item.prerequisites.map((id) => gone.get(id)).find((found) => found !== undefined);
        if (on === undefined) continue;
        if (state.current.get(item.key) === item && !dropped(item.key)) {
          if (handoverOf(state, identities, item.key) !== 'handed-over') {
            const name = titles.get(item.key) ?? item.title;
            throw new BuildHandoffError('build_selection',
              `${name} waits on ${titles.get(on.key) ?? on.title}, which this approval ${dropped(on.key) ? 'cancels' : 'hands over again'}: tick ${name} too, so it waits on what the plan says now.`,
              { heists: [item.key] });
          }
          moved.add(item.key);
        }
        replace.add(item);
        gone.set(item.entryId, item);
        grew = true;
      }
    }
    const inOrder = (set: ReadonlySet<string>): string[] => keys.filter((key) => set.has(key));
    return {
      ticked: inOrder(ticked), moved: inOrder(moved),
      selection: [...inOrder(new Set([...ticked, ...moved])), ...(copy ? [BLUEPRINT_FILE_HEIST] : [])],
      copy, replace: [...replace],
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
    const names = joinNames(starting.map((key) => (key === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_TITLE : titles.get(key) ?? state.current.get(key)!.title)));
    throw new BuildHandoffError('build_stale', `GC is starting ${names} right now: look again in a moment.`, { heists: starting, revision, changes: [] });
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
      notesWaiting: waitingNotes(view.notes).map((note) => ({ id: note.id, on: notePartName(note.on.part, note.on.key) })),
    };
    if (doc === null || doc.build === null) return { ...base, limits: [], heists: [], dropped: [], blueprintFile: { path, current: false } };
    const source = ledger.planBuildSource(planId, view.blueprint!.revision);
    const identities = planVersionIdentities(source);
    const state = stateOf(planId);
    const keys = doc.build.heists.map((heist) => heist.key);
    const inPlan = new Set(keys);
    const heists = doc.build.heists.map((heist): BuildHeistView => {
      const current = state.current.get(heist.key);
      const handover = handoverOf(state, identities, heist.key);
      return {
        key: heist.key, title: heist.title, handover,
        entry: current === undefined ? null : { id: current.entryId, state: current.row.state, job: current.row.jobId === null ? null : ledger.getJob(current.row.jobId)?.status ?? null },
        moves: current === undefined || current.started ? [] : [...new Set(waitingOn(state, current.entryId).map((item) => item.key))].filter((key) => key !== heist.key),
      };
    });
    const dropped = [...state.current.values()]
      .filter((item) => item.key !== BLUEPRINT_FILE_HEIST && !inPlan.has(item.key) && !item.dead)
      .map((item) => ({ key: item.key, title: item.title, entryId: item.entryId, started: item.started }));
    return {
      ...base, limits: limitsOf(source, measureOf(planId)), heists, dropped,
      blueprintFile: { path, current: handoverOf(state, identities, BLUEPRINT_FILE_HEIST) === 'handed-over' },
    };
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
      throw new BuildHandoffError('build_stale', `Margo wrote version ${latest} a moment ago: read it, then approve it.`, { revision: latest, changes: [] });
    }
    const waiting = waitingNotes(view.notes);
    if (waiting.length > 0) {
      const ids = joinNames(waiting.map((note) => note.id));
      const which = waiting.length === 1 ? `your note ${ids} on ${notePartName(waiting[0]!.on.part, waiting[0]!.on.key)}` : `your notes ${ids}`;
      throw new BuildHandoffError('build_not_ready', `Margo has not closed ${which} yet: approve once she has, so the plan you approve takes ${waiting.length === 1 ? 'it' : 'them'} in.`, { notes: waiting.map((note) => note.id) });
    }
    return view;
  }

  function limits(planId: string): readonly BuildLimit[] {
    const view = ledger.getPlanView(planId);
    if (view.blueprint?.format !== 2 || view.blueprint.document.build === null) return [];
    return limitsOf(ledger.planBuildSource(planId, view.blueprint.revision), measureOf(planId));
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
      options.pipeline.cancel(item.entryId, `A newer approval of the build plan for ${planName} replaced it before it started.`, { by: 'plan-room' });
      return { key: item.key, title: item.title, entryId: item.entryId };
    });
  }
  /** The approval's words: the FEED row and the line in the plan's
   * conversation, so an approval the owner did not make is seen. */
  function approvalWords(planName: string, handed: readonly HandedOver[], cancelled: readonly { readonly key: string; readonly title: string }[], failedAgain: readonly string[]): string {
    const lines = [`The build plan for ${planName} was approved.`];
    const queued = queuedWords(handed.filter((item) => item.key !== BLUEPRINT_FILE_HEIST));
    if (queued !== null) lines.push(queued);
    if (handed.some((item) => item.key === BLUEPRINT_FILE_HEIST)) lines.push('A copy of the plan goes into the repository.');
    if (failedAgain.length > 0) lines.push(`${joinNames(failedAgain)} ${failedAgain.length === 1 ? 'goes' : 'go'} again: the earlier hand-over failed or was cancelled.`);
    const going = new Set(handed.map((item) => item.key));
    const replaced = cancelled.filter((item) => going.has(item.key) && item.key !== BLUEPRINT_FILE_HEIST).map((item) => item.title);
    const dropped = cancelled.filter((item) => !going.has(item.key) && item.key !== BLUEPRINT_FILE_HEIST).map((item) => item.title);
    if (replaced.length > 0) lines.push(`${joinNames(replaced)} ${replaced.length === 1 ? 'replaces the one' : 'replace the ones'} handed over before, which had not started.`);
    if (dropped.length > 0) lines.push(`${joinNames(dropped)} ${dropped.length === 1 ? 'is' : 'are'} no longer in the plan and ${dropped.length === 1 ? 'was' : 'were'} cancelled before ${dropped.length === 1 ? 'it' : 'they'} started.`);
    return lines.join(' ');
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
    throw new BuildHandoffError('planner_working', `Margo is working on ${name} right now. Approve once she has finished, so the plan you approve is the one you read.`);
  }

  async function approveNow(planId: string, input: ApproveBody, seen: string | null): Promise<BuildApproved> {
    notBusy();
    const view = ledger.getPlanView(planId);
    const { plan } = view;
    if (plan.status === 'archived') throw new PlanError('plan_archived', `plan "${plan.name}" is archived and takes no more changes`);
    if (plan.repo === null) throw new BuildHandoffError('build_no_repository', `${plan.name} has no repository yet, so its build can't start.`);
    const repo = repoOf(planId);
    if (repo === null) throw new BuildHandoffError('build_no_repository', notManaged(plan.name, plan.repo));
    const state = stateOf(planId);
    const newest = state.newest;
    // The same approval again: the newest one, with the same version,
    // sha256, ticks and copy choice. While none of its heists failed, it
    // went through already (even after Margo wrote a newer version).
    if (newest !== null && newest.approvalId === approvalIdOf(input, newest.after) && !state.handed.some((item) => item.approvalId === newest.approvalId && item.dead)) {
      const own = state.handed.filter((item) => item.approvalId === newest.approvalId);
      return { approval: newest, handedOver: handedOver(own), cancelled: [], again: true, words: `This approval of ${plan.name} went through already: nothing is handed over twice.` };
    }
    const same = newest !== null && newest.approvalId === approvalIdOf(input, newest.after);
    if (seen !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
    const approvalId = approvalIdOf(input, newest?.approvalId ?? null);
    if (newest !== null && newest.revision > input.revision) throw new BuildHandoffError('build_stale', 'You approved a newer version of this plan since. Open it again.', { revision: view.blueprint?.revision ?? input.revision, changes: [] });

    if (view.blueprint === null) throw new BuildHandoffError('build_not_ready', `${plan.name} has no Blueprint yet, so there is no build plan to approve.`);
    const latest = view.blueprint.revision;
    if (input.revision > latest) throw new PlanError('plan_invalid', `${plan.name} has no version ${input.revision}: its newest is version ${latest}`);
    if (input.revision < latest) {
      const read = ledger.getPlanBlueprint(planId, input.revision);
      const newestDoc = view.blueprint;
      const changed = read.format === 2 && newestDoc.format === 2 ? changesBetween(read.document, newestDoc.document) : { words: 'the Blueprint changed', changes: [] };
      throw new BuildHandoffError('build_stale',
        `Margo wrote version ${latest} after version ${input.revision}, the one you read: ${changed.words}. Read version ${latest}, then approve it.`,
        { revision: latest, changes: changed.changes });
    }
    const doc = view.blueprint.format === 2 ? view.blueprint.document : null;
    if (doc?.shape !== 'agreed') throw new BuildHandoffError('build_not_ready', `Version ${latest} of ${plan.name} is still a draft: agree the Blueprint with Margo first, then approve its build plan.`);
    // An agreed version carries its build plan; one agreed before GC kept
    // build plans has none.
    if (doc.build === null) throw new BuildHandoffError('build_not_ready', `Version ${latest} of ${plan.name} was agreed before Blueprints carried a build plan: ask Margo to write it again with one, then approve that.`);
    stillAsRead(planId, latest);
    if (buildPlanSha256(doc.build) !== input.sha256) throw new BuildHandoffError('build_changed', `This is not the build plan of version ${latest} as GC keeps it: read it again, then approve what you see.`);
    const heists = doc.build.heists;
    const keys = heists.map((heist) => heist.key);
    const titles = new Map(heists.map((heist) => [heist.key, heist.title]));
    const unknown = input.selected.filter((key) => !titles.has(key));
    if (unknown.length > 0) throw new PlanError('plan_invalid', `version ${latest}'s build plan has no heist ${unknown.map((key) => `"${key}"`).join(', ')}`);

    const source = ledger.planBuildSource(planId, latest);
    const identities = planVersionIdentities(source);
    const handover = (key: string): BuildHandover => handoverOf(state, identities, key);
    // The same approval sent again after some of its heists failed hands
    // those over again; the rest of it stands.
    const ticked = new Set(same ? input.selected.filter((key) => handover(key) !== 'handed-over') : input.selected);
    const again = keys.filter((key) => ticked.has(key) && handover(key) === 'handed-over');
    if (again.length > 0) {
      throw new BuildHandoffError('build_selection', `${joinNames(again.map((key) => titles.get(key)!))} ${again.length === 1 ? 'is' : 'are'} already handed over as ${again.length === 1 ? 'it reads' : 'they read'} in this version: untick ${again.length === 1 ? 'it' : 'them'}.`, { heists: again });
    }
    const planned = effectOf(state, keys, titles, identities, ticked, input.blueprintFile);
    const going = new Set([...planned.ticked, ...planned.moved]);
    for (const heist of heists.filter((candidate) => going.has(candidate.key))) {
      const missing = heist.after.filter((key) => !going.has(key) && handover(key) !== 'handed-over');
      if (missing.length > 0) {
        const names = joinNames(missing.map((key) => titles.get(key)!));
        throw new BuildHandoffError('build_selection', `${heist.title} waits on ${names}: tick ${names} too, or approve ${missing.length === 1 ? 'it' : 'them'} first.`, { heists: missing });
      }
    }
    // What holds a heist back: an open question, or an answer given after
    // this version, that a step of the heists it holds rests on; or more of
    // the plan than a minion can read whole.
    const limits = limitsOf(source, { workflow: options.intake.workflow(), repoPath: repo.path });
    refuseHeld(doc, view.questions, limits, going, titles, planned.copy);
    if (planned.selection.length === 0 && planned.replace.length === 0) {
      throw new BuildHandoffError('build_selection', 'There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.');
    }
    const failedAgain = planned.ticked.filter((key) => handover(key) === 'failed').map((key) => titles.get(key)!);
    // Heists GC hands over again, and the copy: one the pipeline is starting
    // right now is named, and the rest can go without it.
    const handsOver = [...planned.ticked, ...planned.moved, ...(planned.copy ? [BLUEPRINT_FILE_HEIST] : [])];
    startingNow(state, handsOver, titles, latest);
    const accepted = acceptedOf(state, planned.replace);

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
          throw new BuildHandoffError('build_too_large', `${plan.name}'s plan is too large to hand to the minions in one piece: ask Margo to shorten the Blueprint.`);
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
        if (repoNow === null) throw new BuildHandoffError('build_no_repository', notManaged(plan.name, repo.name));
        if (repoNow.name !== repo.name || repoNow.path !== repo.path) {
          throw new BuildHandoffError('build_no_repository', `GC's settings for ${plan.name}'s repository changed a moment ago: approve again.`);
        }
        refuseHeld(doc, fresh.questions, limits, going, titles, planned.copy);
        const now = stateOf(planId);
        if ((now.newest?.approvalId ?? null) !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
        startingNow(now, [...handsOver, ...planned.replace.map((item) => item.key)], titles, latest);
        const effect = effectOf(now, keys, titles, identities, ticked, input.blueprintFile);
        if (fingerprint(effect, acceptedOf(now, effect.replace)) !== fingerprint(planned, accepted)) {
          const moved = new Set([...planned.replace, ...effect.replace].filter((item) => !planned.replace.some((other) => other.entryId === item.entryId) || !effect.replace.some((other) => other.entryId === item.entryId)).map((item) => item.key));
          const names = joinNames([...moved].map((key) => titles.get(key) ?? key));
          throw new BuildHandoffError('build_stale', moved.size > 0 ? `${names} changed in the queue a moment ago: read the plan again, then approve.` : 'The queue changed a moment ago: read the plan again, then approve.', { heists: [...moved], revision: latest, changes: [] });
        }
        if (prepared !== null) options.approval.commitPlan(prepared);
        const cancelled = cancel(plan.name, planned.replace, keys);
        const approval = ledger.recordPlanBuildApproval({
          approvalId, planId, revision: latest, sha256: input.sha256, selected: planned.ticked, moved: planned.moved,
          cancelled: [...new Set(cancelled.map((item) => item.key))], blueprintFile: planned.copy, repo: repo.name, after: newest?.approvalId ?? null,
          handOvers: keptAfter(now, new Set(cancelled.map((item) => item.entryId)), added, inPlan),
        });
        const handed = handedOver(added, titles);
        const words = approvalWords(plan.name, handed, cancelled.map((item) => ({ key: item.key, title: titles.get(item.key) ?? item.title })), failedAgain);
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
      timer = setTimeout(() => reject(new BuildHandoffError('build_interrupted', `GC took too long to read ${planName}'s plan for the hand-over, and nothing changed: approve again.`)), options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS);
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

  return { view, limits, approve, handedOverEntry };
}

/** What the pipeline made of the heists an approval queued, counted as
 * they are: "GC queued 5 heists: 2 can start now, 3 wait for others." Null
 * when it queued none. */
function queuedWords(heists: readonly HandedOver[]): string | null {
  if (heists.length === 0) return null;
  const started = heists.filter((item) => item.state === 'admitting' || item.state === 'admitted').length;
  const ready = heists.filter((item) => item.state === 'ready').length;
  const waiting = heists.length - started - ready;
  const one = heists.length === 1;
  const parts = [
    ...(started > 0 ? [one ? 'it has started' : `${started} ${started === 1 ? 'has' : 'have'} started`] : []),
    ...(ready > 0 ? [one ? 'it can start now' : `${ready} can start now`] : []),
    ...(waiting > 0 ? [one ? 'it waits for others' : `${waiting} ${waiting === 1 ? 'waits' : 'wait'} for others`] : []),
  ];
  return `GC queued ${heists.length} ${one ? 'heist' : 'heists'}: ${parts.join(', ')}.`;
}

/** A write of an approval's transaction that failed: all of it rolled
 * back, so the same approval goes through when it is sent again. */
function interrupted(error: unknown, planName: string): unknown {
  if (error instanceof BuildHandoffError || (error instanceof PlanError && error.code === 'plan_archived')) return error;
  if (error instanceof PlanError && error.code === 'build_approved_since') return overtaken(planName);
  return new BuildHandoffError('build_interrupted', 'GC was interrupted while handing the heists over, and nothing changed: approve again.', {}, undefined, error);
}

/** An intake refusal: its words and status under one code. Anything else
 * is GC's own failure. */
function refused(error: unknown): unknown {
  if (error instanceof IntakeError) return new BuildHandoffError('build_refused', error.message, { intake: error.code }, error.status);
  return error;
}
