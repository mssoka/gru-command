import { IntakePartialFailure, INTAKE_SOURCE_POLICY, type IntakeApprovalService } from '../intake/approval.js';
import { INTAKE_MAX_OUTPUT_BYTES, type IntakeService } from '../intake/service.js';
import { INTAKE_MAX_AGGREGATE_BYTES } from '../intake/sources.js';
import { canonical, digest, IntakeError, type IntakeReadback, type IntakeReviewRecord, type Snapshot } from '../intake/types.js';
import type { PipelineService } from '../dispatch/pipeline.js';
import type { LedgerApi } from '../ledger/api.js';
import type { PipelineEntryRecord } from '../ledger/pipeline.js';
import { PlanError, type PlanBuildApproval, type PlanRepoCreated, type PlanRepoFailed, type PlanViewQuestion } from '../ledger/plans.js';
import type { BlueprintDocument, BuildHeist } from './blueprint-doc.js';
import { buildHolds, holdWords, joinNames, type BuildHold } from './build-plan.js';
import {
  BLUEPRINT_FILE_HEIST,
  BLUEPRINT_FILE_TITLE,
  blueprintFilePath,
  isPlanCapture,
  PLAN_BRIEFING_MAX_BYTES,
  planBuildCapture,
  planBuildIntakePlan,
  planEntryIdentity,
  planVersionIdentities,
  renderPlanHeistBriefing,
  setUpHeistKey,
  type PlanBuildSource,
} from './build-slice.js';
import { NewRepoError, suggestRepoName, type NewRepoCheck, type NewRepoService, type NewRepoStep } from './new-repo.js';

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
 * - The same approval sent again finishes what an interruption left; an
 *   older one after a newer approval is refused. GC also finishes the
 *   newest approval of each plan at its next start (`finishInterrupted`).
 * - Approvals of one plan run one at a time; one that waited behind another
 *   is refused unless it is the same.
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
  build_started: 409,
  build_overtaken: 409,
  build_history_full: 409,
  build_too_large: 413,
  build_interrupted: 503,
  build_refused: 409,
  build_repository: 409,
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
  constructor(readonly code: BuildErrorCode, message: string, readonly details: Readonly<Record<string, unknown>> = {}, status?: number) {
    super(message);
    this.name = 'BuildHandoffError';
    this.status = status ?? BUILD_ERROR_STATUS[code];
  }
}

export interface BuildHandoffOptions {
  readonly ledger: Pick<LedgerApi,
    | 'getPlanView' | 'getPlanBlueprint' | 'planBuildSource' | 'recordPlanBuildApproval' | 'listPlanBuildApprovals' | 'recordPlanNotice' | 'listPlans'
    | 'listApprovedIntakeReviews' | 'getIntakeReview' | 'getJob'
    | 'recordPlanRepoCreated' | 'recordPlanRepoFailed' | 'latestPlanRepoFailure' | 'planRepoCreation'>;
  readonly intake: Pick<IntakeService, 'previewPlan' | 'read'>;
  readonly approval: Pick<IntakeApprovalService, 'review' | 'approve'>;
  readonly pipeline: Pick<PipelineService, 'entry' | 'cancel'>;
  /** The path of a managed repository, by its name; null when the name is
   * not one now. */
  readonly repoPath: (name: string) => string | null;
  /** The plan whose planner turn is running, or null. */
  readonly busy: () => string | null;
  /** A FEED row (routing `fyi`), posted once per id. */
  readonly notify: (row: { readonly id: string; readonly title: string }) => void;
  /** Creates the repository of a plan that has none, inside its approval
   * (src/plans/new-repo.ts). Without it such a plan can't be built. */
  readonly newRepo?: Pick<NewRepoService, 'check' | 'create'>;
  readonly now?: () => Date;
}

/** A repository GC is creating for a plan now: the step it is on. Held in
 * memory: the ledger records how it ended. */
export interface RepoCreating {
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  readonly step: NewRepoStep;
  readonly startedAt: string;
}

/** A plan that has no repository, or got one from GC: what the page shows
 * about it. */
export interface NewRepositoryView {
  /** A name from the plan's, for the page's field. */
  readonly suggested: string;
  readonly creating: RepoCreating | null;
  /** How the newest try ended, while the plan has no repository. */
  readonly failure: PlanRepoFailed | null;
  readonly created: PlanRepoCreated | null;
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

export type BuildLimitKind = 'answers' | 'heist' | 'blueprint' | 'plan' | 'approval' | 'setup';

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
  /** Null for a plan built in a repository GC did not create for it. */
  readonly newRepository: NewRepositoryView | null;
}

/** A heist the approval handed over, with its pipeline entry. */
export interface HandedOver {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** The pipeline entry's state; null while intake holds it but the
   * pipeline does not yet (an interrupted approval). */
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
  /** Before the press, only reading: whether GC can create the plan's
   * repository under `name` (on `host`, or the one it would choose). */
  repository(planId: string, name: string, host: string | null): Promise<NewRepoCheck>;
  /** At GC's start: finish the newest approval of each open plan that an
   * interruption cut off after intake recorded it. A plan that could not be
   * finished says why (`error`); the others still are. */
  finishInterrupted(): readonly { readonly planId: string; readonly approvalId: string; readonly error: string | null }[];
}

/** sha256 of a build plan as GC stores it: what an approval binds to. */
export function buildPlanSha256(build: NonNullable<BlueprintDocument['build']>): string {
  return digest(JSON.stringify(build));
}

/** An approval's id: `v<version>-<16 hex>`. Only the Plan page's approvals
 * have one; intake's routes never reach a plan's intake id. */
const APPROVAL_ID = /^v([1-9][0-9]{0,8})-[0-9a-f]{16}$/u;

/** An approval under a plan's intake id the Plan page did not make. */
function notOurs(approvalId: string): BuildHandoffError {
  return new BuildHandoffError('build_refused', `GC found an approval of this plan it did not make (${approvalId.slice(0, 80)}), so it hands nothing over from this plan. Tell Gru.`, {}, 500);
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

function approvalRevision(approvalId: string): number {
  const match = APPROVAL_ID.exec(approvalId);
  if (match === null) throw notOurs(approvalId);
  return Number(match[1]);
}

function isPlanBriefing(briefing: string): boolean {
  try {
    const parsed = JSON.parse(briefing) as { readonly heist?: unknown; readonly plan?: unknown };
    return typeof parsed.heist === 'object' && parsed.heist !== null && typeof parsed.plan === 'object' && parsed.plan !== null;
  } catch {
    return false;
  }
}

interface ApproveBody {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly blueprintFile: boolean;
  /** The repository GC creates for a plan that has none. */
  readonly repository: { readonly name: string; readonly host: string } | null;
}

const BODY_FIELDS = ['surface', 'revision', 'sha256', 'selected', 'blueprintFile', 'repository'];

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
  return { revision, sha256, selected: selected as string[], blueprintFile, repository: parseRepository(body['repository']) };
}

function parseRepository(value: unknown): ApproveBody['repository'] {
  if (value === undefined) return null;
  const shape = 'repository names the one GC creates for a plan without one: {"name": "pantry-pal", "host": "github.com"}';
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PlanError('plan_invalid', shape);
  const { name, host, ...rest } = value as Record<string, unknown>;
  if (typeof name !== 'string' || typeof host !== 'string' || Object.keys(rest).length > 0 || name === '' || host === '') throw new PlanError('plan_invalid', shape);
  return { name, host: host.toLowerCase() };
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
  const rest = held.size < ticked.size ? ` Untick ${joinNames(order.map((key) => titles.get(key) ?? key))} to approve the rest now.` : '';
  return { sentence: `${said.join(' ')}${rest}`, held: order };
}

/** The briefing of one entry handed over can be measured with stand-ins
 * the size of the real request ids. */
const ENTRY_OVERHEAD_BYTES = 1024;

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
function limitsOf(source: PlanBuildSource): readonly BuildLimit[] {
  const setUp = setUpLimit(source);
  return setUp === null ? sizeLimitsOf(source) : [setUp, ...sizeLimitsOf(source)];
}

/** What is too large to hand over in a version, the answers counted. */
function sizeLimitsOf(source: PlanBuildSource): readonly BuildLimit[] {
  const capture = planBuildCapture(source);
  const plan = planBuildIntakePlan(source, capture);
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
  // Stand-ins as long as the real ids, and every heist ticked.
  const approval = { intakeId: source.planId, requestId: `v${source.revision}-${'0'.repeat(16)}`, revisionId: '0'.repeat(64), selected: plan.heists.map((heist) => heist.id).sort() };
  const workflow = { id: 'w'.repeat(64), sha256: '0'.repeat(64) } as never;
  const render = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): string =>
    renderPlanHeistBriefing({ proposal: { snapshots: [...snapshots], workflow }, heist, sourcePolicy: INTAKE_SOURCE_POLICY, approval });
  const bytes = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): number => Buffer.byteLength(render(snapshots, heist));
  const limits: BuildLimit[] = [];
  const byAnswers: string[] = [];
  let total = 0;
  for (const heist of plan.heists) {
    const briefing = render(capture.snapshots, heist);
    const size = Buffer.byteLength(briefing);
    // Intake's record holds each briefing as a JSON string, escaped.
    total += Buffer.byteLength(JSON.stringify(briefing)) + ENTRY_OVERHEAD_BYTES;
    if (size <= PLAN_BRIEFING_MAX_BYTES) continue;
    if (heist.id === BLUEPRINT_FILE_HEIST) {
      limits.push({ kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' });
    } else if (bytes(plain, heist) <= PLAN_BRIEFING_MAX_BYTES) {
      byAnswers.push(heist.id);
    } else {
      limits.push({ kind: 'heist', heists: [heist.id], words: `“${titles.get(heist.id) ?? heist.id}” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.` });
    }
  }
  if (byAnswers.length > 0) limits.unshift({ kind: 'answers', heists: byAnswers, words: answers });
  if (total > INTAKE_MAX_OUTPUT_BYTES) limits.push({ kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' });
  return limits;
}

/** One hand-over of a heist: an entry of an approval intake holds for the
 * plan, with its pipeline row. */
interface Handed {
  readonly key: string;
  readonly entryId: string;
  readonly title: string;
  readonly identity: string;
  readonly prerequisites: readonly string[];
  /** Which approval, oldest first. */
  readonly review: number;
  /** Null when the approval was cut off before the pipeline took it. */
  readonly row: PipelineEntryRecord | null;
  /** Failed, cancelled, or its job binned. */
  readonly dead: boolean;
  readonly started: boolean;
}

interface BuildState {
  readonly reviews: readonly IntakeReviewRecord[];
  readonly handed: readonly Handed[];
  /** By key: the hand-over of the newest approval with a pipeline entry. */
  readonly current: ReadonlyMap<string, Handed>;
}

const EMPTY_STATE: BuildState = { reviews: [], handed: [], current: new Map() };

function waiting(item: Handed): boolean {
  return item.row !== null && !item.dead && !item.started;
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

export function createBuildHandoff(options: BuildHandoffOptions): BuildHandoff {
  const { ledger } = options;
  const now = options.now ?? (() => new Date());
  /** One approval of a plan at a time. */
  const queues = new Map<string, Promise<unknown>>();
  /** The repositories GC is creating now, by plan. */
  const creating = new Map<string, RepoCreating>();

  function stateOf(repoPath: string, planId: string): BuildState {
    const reviews = ledger.listApprovedIntakeReviews(repoPath, planId);
    const handed: Handed[] = [];
    reviews.forEach((review, index) => {
      approvalRevision(review.requestId);
      if (!review.entries.every((item) => isPlanBriefing(item.briefing))) throw notOurs(review.requestId);
      review.selected.forEach((key, at) => {
        const entry = review.entries[at]!;
        const row = options.pipeline.entry(entry.id);
        const dead = row !== null && (row.state === 'failed' || row.state === 'cancelled' || ledger.getJob(row.jobId ?? entry.id)?.status === 'binned');
        handed.push({
          key, entryId: entry.id, title: entry.title, identity: planEntryIdentity(entry.briefing),
          prerequisites: entry.prerequisites.map((prerequisite) => prerequisite.id), review: index, row, dead,
          started: row !== null && !dead && (row.state === 'admitting' || row.state === 'admitted'),
        });
      });
    });
    const current = new Map<string, Handed>();
    for (const item of handed) if (item.row !== null) current.set(item.key, item);
    return { reviews, handed, current };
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

  /** The entries the newest approval (`index`) leaves behind: not started,
   * from older approvals, of a heist it hands over or one its version
   * dropped. The same set its approval cancelled, or would have. */
  function leftBehind(state: BuildState, index: number, keys: readonly string[]): readonly Handed[] {
    const review = state.reviews[index]!;
    const selected = new Set(review.selected);
    const inPlan = new Set(keys);
    return state.handed.filter((item) => item.review < index && waiting(item)
      && (selected.has(item.key) || (item.key !== BLUEPRINT_FILE_HEIST && !inPlan.has(item.key))));
  }

  function repoOf(planId: string): { readonly name: string; readonly path: string } | null {
    const { plan } = ledger.getPlanView(planId);
    if (plan.repo === null) return null;
    const path = options.repoPath(plan.repo);
    return path === null ? null : { name: plan.repo, path };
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
      newRepository: newRepositoryOf(planId, view.plan),
    };
    if (doc === null || doc.build === null) return { ...base, limits: [], heists: [], dropped: [], blueprintFile: { path, current: false } };
    const source = ledger.planBuildSource(planId, view.blueprint!.revision);
    const identities = planVersionIdentities(source);
    const repo = repoOf(planId);
    const state = repo === null ? EMPTY_STATE : stateOf(repo.path, planId);
    const keys = doc.build.heists.map((heist) => heist.key);
    const inPlan = new Set(keys);
    const heists = doc.build.heists.map((heist): BuildHeistView => {
      const current = state.current.get(heist.key);
      const handover = handoverOf(state, identities, heist.key);
      return {
        key: heist.key, title: heist.title, handover,
        entry: current === undefined ? null : { id: current.entryId, state: current.row!.state, job: current.row!.jobId === null ? null : ledger.getJob(current.row!.jobId)?.status ?? null },
        moves: current === undefined || current.started ? [] : [...new Set(waitingOn(state, current.entryId).map((item) => item.key))].filter((key) => key !== heist.key),
      };
    });
    const dropped = [...state.current.values()]
      .filter((item) => item.key !== BLUEPRINT_FILE_HEIST && !inPlan.has(item.key) && !item.dead)
      .map((item) => ({ key: item.key, title: item.title, entryId: item.entryId, started: item.started }));
    return {
      ...base, limits: limitsOf(source), heists, dropped,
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

  function limits(planId: string): readonly BuildLimit[] {
    const view = ledger.getPlanView(planId);
    if (view.blueprint?.format !== 2 || view.blueprint.document.build === null) return [];
    return limitsOf(ledger.planBuildSource(planId, view.blueprint.revision));
  }

  /** The heists intake holds for an approval, with the pipeline's state. */
  function handedOver(readback: IntakeReadback, titles: ReadonlyMap<string, string>, fallback: ReadonlyMap<string, string>): readonly HandedOver[] {
    const title = (key: string): string => (key === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_TITLE : titles.get(key) ?? fallback.get(key) ?? key);
    return [
      ...readback.accepted.map(({ heistId, entryId, state }) => ({ key: heistId, title: title(heistId), entryId, state })),
      ...readback.remaining.map(({ heistId, entryId }) => ({ key: heistId, title: title(heistId), entryId, state: null })),
    ];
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
  function approvalWords(planName: string, handed: readonly HandedOver[], cancelled: readonly { readonly key: string; readonly title: string }[], failedAgain: readonly string[], finished: boolean): string {
    const heists = handed.filter((item) => item.key !== BLUEPRINT_FILE_HEIST);
    const waits = heists.filter((item) => item.state === 'waiting' || item.state === null).length;
    const started = heists.length - waits;
    const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
    const parts = [
      ...(started > 0 ? [`GC started ${count(started, 'heist', 'heists')}`] : []),
      ...(waits > 0 ? [started > 0 ? count(waits, 'waits', 'wait') : count(waits, 'heist waits', 'heists wait')] : []),
    ];
    const lines = [`The build plan for ${planName} was approved on the Plan page: ${parts.length === 0 ? 'GC handed no heist over' : parts.join(', ')}.`];
    if (handed.some((item) => item.key === BLUEPRINT_FILE_HEIST)) lines.push('A copy of the plan goes into the repository.');
    if (failedAgain.length > 0) lines.push(`${joinNames(failedAgain)} ${failedAgain.length === 1 ? 'goes' : 'go'} again: the earlier hand-over failed or was cancelled.`);
    const going = new Set(handed.map((item) => item.key));
    const replaced = cancelled.filter((item) => going.has(item.key) && item.key !== BLUEPRINT_FILE_HEIST).map((item) => item.title);
    const dropped = cancelled.filter((item) => !going.has(item.key) && item.key !== BLUEPRINT_FILE_HEIST).map((item) => item.title);
    if (replaced.length > 0) lines.push(`${joinNames(replaced)} ${replaced.length === 1 ? 'replaces the one' : 'replace the ones'} handed over before, which had not started.`);
    if (dropped.length > 0) lines.push(`${joinNames(dropped)} ${dropped.length === 1 ? 'is' : 'are'} no longer in the plan and ${dropped.length === 1 ? 'was' : 'were'} cancelled before ${dropped.length === 1 ? 'it' : 'they'} started.`);
    if (finished) lines.push('GC finished handing it over after an interruption.');
    return lines.join(' ');
  }

  /** Record the approval once, with its FEED row and its line in the plan's
   * conversation the first time. */
  function recordOnce(planId: string, approval: Omit<PlanBuildApproval, 'approvedAt'>, words: () => string): { readonly approval: PlanBuildApproval; readonly words: string } {
    const before = ledger.listPlanBuildApprovals(planId).find((item) => item.approvalId === approval.approvalId);
    if (before !== undefined) return { approval: before, words: words() };
    const recorded = ledger.recordPlanBuildApproval(approval);
    const said = words();
    ledger.recordPlanNotice(planId, said);
    options.notify({ id: `plan-build-approved-${planId}-${approval.approvalId}`, title: said });
    return { approval: recorded, words: said };
  }

  /**
   * Finish the newest approval (`index`) intake holds for a plan: enqueue
   * what an interruption left, cancel what it leaves behind, and record it.
   * Trusts only a plan capture of this plan and version.
   */
  function finish(planId: string, repo: { readonly name: string; readonly path: string }, state: BuildState, index: number, recorded: PlanBuildApproval | undefined): { readonly readback: IntakeReadback; readonly approval: PlanBuildApproval; readonly cancelled: readonly { readonly key: string; readonly title: string; readonly entryId: string }[]; readonly words: string; readonly titles: ReadonlyMap<string, string> } {
    const review = state.reviews[index]!;
    const revision = approvalRevision(review.requestId);
    const proposal = options.intake.read(repo.path, planId, review.requestId);
    const ours = isPlanCapture(proposal) && proposal.snapshots.every((snapshot) => snapshot.identifiers['plan'] === planId && snapshot.identifiers['version'] === String(revision));
    if (!ours) throw notOurs(review.requestId);
    const { plan } = ledger.getPlanView(planId);
    const shown = ledger.getPlanBlueprint(planId, revision);
    const doc = shown.format === 2 ? shown.document : null;
    if (doc === null || doc.build === null) throw new BuildHandoffError('build_refused', `Version ${revision} of ${plan.name} has no build plan, so GC can't finish its approval. Tell Gru.`, {}, 500);
    const keys = doc.build.heists.map((heist) => heist.key);
    const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
    const behind = leftBehind(state, index, keys);
    const own = new Map(review.selected.map((key, at) => [key, review.entries[at]!]));
    // Ticked or moved, when the event was not recorded: a heist moved when
    // an entry it replaced was handed over as it reads in this approval.
    const moved = keys.filter((key) => own.has(key) && behind.some((item) => item.key === key && item.identity === planEntryIdentity(own.get(key)!.briefing)));
    const approval: Omit<PlanBuildApproval, 'approvedAt'> = recorded ?? {
      approvalId: review.requestId, planId, revision, sha256: buildPlanSha256(doc.build),
      selected: keys.filter((key) => own.has(key) && !moved.includes(key)), moved,
      cancelled: [...new Set([...keys, BLUEPRINT_FILE_HEIST, ...behind.map((item) => item.key)])].filter((key) => behind.some((item) => item.key === key)), blueprintFile: own.has(BLUEPRINT_FILE_HEIST), repo: repo.name,
    };
    const open = isOpen(state, index, keys, recorded);
    let cancelled: ReturnType<typeof cancel> = [];
    const readback = handOver(plan.name, () => options.approval.approve({
      repoPath: repo.path, intakeId: planId, requestId: review.requestId, revisionId: review.revisionId, expectedToken: review.previousToken, selected: review.selected,
    }, 'plan'), () => {
      cancelled = cancel(plan.name, behind, keys);
      recordOnce(planId, approval, () => interruptedWords(plan.name));
    });
    if (!open) return { readback, approval: recorded!, cancelled: [], words: `This approval of ${plan.name} went through already: nothing is handed over twice.`, titles };
    cancelled = cancel(plan.name, behind, keys);
    const handed = handedOver(readback, titles, new Map(state.handed.map((item) => [item.key, item.title])));
    const said = approvalWords(plan.name, handed, cancelled.map((item) => ({ key: item.key, title: titles.get(item.key) ?? item.title })), [], true);
    if (recorded === undefined) {
      const result = recordOnce(planId, approval, () => said);
      return { readback, approval: result.approval, cancelled, words: result.words, titles };
    }
    // Recorded when it was cut off: its finish is seen too.
    ledger.recordPlanNotice(planId, said);
    options.notify({ id: `plan-build-finished-${planId}-${review.requestId}`, title: said });
    return { readback, approval: recorded, cancelled, words: said, titles };
  }

  /** Whether the newest approval (`index`) has something left to finish:
   * an entry the pipeline never took, an older entry it leaves behind not
   * yet cancelled, or its record. */
  function isOpen(state: BuildState, index: number, keys: readonly string[], recorded: PlanBuildApproval | undefined): boolean {
    return recorded === undefined || state.handed.some((item) => item.review === index && item.row === null) || leftBehind(state, index, keys).length > 0;
  }

  async function approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved> {
    const input = parseBody(body);
    ledger.getPlanView(planId);
    const repo = repoOf(planId);
    const newestId = (): string | null => (repo === null ? null : ledger.listApprovedIntakeReviews(repo.path, planId).at(-1)?.requestId ?? null);
    const seen = newestId();
    const previous = queues.get(planId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => approveNow(planId, input, seen));
    queues.set(planId, run);
    try {
      return await run;
    } finally {
      if (queues.get(planId) === run) queues.delete(planId);
    }
  }

  async function approveNow(planId: string, input: ApproveBody, seen: string | null): Promise<BuildApproved> {
    const busy = options.busy();
    if (busy !== null) {
      let name = 'a plan';
      try { name = ledger.getPlanView(busy).plan.name; } catch { /* the busy plan's name is a courtesy */ }
      throw new BuildHandoffError('planner_working', `Margo is working on ${name} right now. Approve once she has finished, so the plan you approve is the one you read.`);
    }
    const view = ledger.getPlanView(planId);
    const { plan } = view;
    if (plan.status === 'archived') throw new PlanError('plan_archived', `plan "${plan.name}" is archived and takes no more changes`);
    // A plan without a repository gets one in its approval, once every
    // other check has passed: the owner names it on the page.
    const wanted = plan.repo === null ? input.repository : null;
    if (plan.repo === null && wanted === null) {
      throw new BuildHandoffError('build_no_repository', `${plan.name} has no repository yet: name it on the Plan page, and GC creates it when you approve.`);
    }
    if (plan.repo !== null && input.repository !== null && input.repository.name !== plan.repo) {
      throw new BuildHandoffError('build_overtaken', `${plan.name} is built in ${plan.repo} now: read the plan again, then approve what is left.`);
    }
    let repo = plan.repo === null ? null : repoOf(planId);
    if (plan.repo !== null && repo === null) throw new BuildHandoffError('build_no_repository', `${plan.name}'s repository, ${plan.repo}, is not one GC manages now, so its build can't start: put ${plan.repo} back in managed_repos in GC's settings file, config.toml, and restart GC, then approve again.`);
    const recorded = ledger.listPlanBuildApprovals(planId);

    let state = repo === null ? EMPTY_STATE : stateOf(repo.path, planId);
    const newest = state.reviews.at(-1);
    // The same approval again: the newest one, with the same version,
    // sha256, ticks and copy choice. While none of its heists failed, finish
    // what an interruption left (even after Margo wrote a newer version).
    const same = newest !== undefined && newest.requestId === approvalIdOf(input, state.reviews.at(-2)?.requestId ?? null);
    const newestIndex = state.reviews.length - 1;
    if (same && repo !== null && !state.handed.some((item) => item.review === newestIndex && item.dead)) {
      const done = finish(planId, repo, state, newestIndex, recorded.find((item) => item.approvalId === newest.requestId));
      const fallback = new Map(state.handed.map((item) => [item.key, item.title]));
      return { approval: done.approval, handedOver: handedOver(done.readback, done.titles, fallback), cancelled: done.cancelled, again: true, words: done.words };
    }
    if (seen !== (newest?.requestId ?? null)) {
      throw new BuildHandoffError('build_overtaken', `Another approval of ${plan.name} went through a moment ago: read the plan again, then approve what is left.`);
    }
    const approvalId = approvalIdOf(input, newest?.requestId ?? null);
    const approvedNewer = state.reviews.some((review) => approvalRevision(review.requestId) > input.revision);
    if (approvedNewer) throw new BuildHandoffError('build_stale', 'You approved a newer version of this plan since. Open it again.', { revision: view.blueprint?.revision ?? input.revision, changes: [] });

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
    // In a repository GC creates, the Blueprint's copy waits on the set-up too.
    const setUp = setUpHeistKey(source);
    if (planned.copy && setUp !== null && !going.has(setUp) && handover(setUp) !== 'handed-over') {
      const name = titles.get(setUp)!;
      throw new BuildHandoffError('build_selection', `The copy of the Blueprint waits on ${name}: tick ${name} too, or leave the copy out for now.`, { heists: [setUp] });
    }
    // What holds a heist back: an open question, or an answer given after
    // this version, that a step of the heists it holds rests on; or more of
    // the plan than a minion can read whole.
    const holds = buildHolds(doc, cardsOf(view.questions));
    const limits = limitsOf(source);
    const blocked = heldWords(holds, limits.filter((limit) => limit.kind !== 'blueprint' && limit.kind !== 'approval'), going, view.questions, titles);
    const copyLimit = planned.copy ? limits.find((limit) => limit.kind === 'blueprint') : undefined;
    if (blocked.held.length > 0 || copyLimit !== undefined) {
      throw new BuildHandoffError('build_held', [blocked.sentence, copyLimit === undefined ? '' : `${copyLimit.words} Untick the copy to approve without it.`].filter(Boolean).join(' '), {
        holds: holds.filter((hold) => hold.heists.some((key) => going.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => going.has(key)) })),
        limits: limits.filter((limit) => limit.heists.some((key) => going.has(key)) || limit === copyLimit),
      });
    }
    if (planned.selection.length === 0 && planned.replace.length === 0) {
      throw new BuildHandoffError('build_selection', 'There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.');
    }
    const failedAgain = planned.ticked.filter((key) => handover(key) === 'failed').map((key) => titles.get(key)!);
    if (repo === null) repo = await createRepository(planId, plan.name, approvalId, wanted!);

    // An approval that only cancels (heists the version dropped, the copy
    // left out) hands nothing to intake.
    if (planned.selection.length === 0) {
      const cancelled = cancel(plan.name, planned.replace, keys);
      const result = recordOnce(planId, {
        approvalId, planId, revision: latest, sha256: input.sha256, selected: [], moved: [], cancelled: [...new Set(cancelled.map((item) => item.key))], blueprintFile: false, repo: repo.name,
      }, () => approvalWords(plan.name, [], cancelled, [], false));
      return { approval: result.approval, handedOver: [], cancelled, again: false, words: result.words };
    }

    let proposal: Awaited<ReturnType<IntakeService['previewPlan']>>;
    const capture = planBuildCapture(source);
    try {
      proposal = await options.intake.previewPlan({ repoPath: repo.path, intakeId: planId, requestId: approvalId, source: { kind: 'plan', planId, revision: latest }, plan: planBuildIntakePlan(source, capture) });
    } catch (error) {
      if (error instanceof IntakeError && (error.code === 'intake_output_bounds' || error.code === 'intake_aggregate_bounds')) {
        throw new BuildHandoffError('build_too_large', `${plan.name}'s plan is too large to hand to the minions in one piece: ask Margo to shorten the Blueprint.`);
      }
      throw refused(error, plan.name);
    }
    // The preview waited: what started meanwhile is not cancelled behind the
    // owner's back. Everything below runs at once.
    const startedSince = planned.replace.filter((item) => {
      const row = options.pipeline.entry(item.entryId);
      return row !== null && (row.state === 'admitting' || row.state === 'admitted');
    });
    if (startedSince.length > 0) {
      const names = joinNames([...new Set(startedSince.map((item) => titles.get(item.key) ?? item.title))]);
      throw new BuildHandoffError('build_started', `${names} ${startedSince.length === 1 ? 'is' : 'are'} already being built: read the plan again, then approve.`, { heists: startedSince.map((item) => item.key) });
    }
    state = stateOf(repo.path, planId);
    const effect = effectOf(state, keys, titles, identities, ticked, input.blueprintFile);
    const head = ledger.getIntakeReview(repo.path, planId);
    const decision = { repoPath: repo.path, intakeId: planId, requestId: approvalId, revisionId: proposal.revisionId };
    let reviewed: IntakeReadback;
    try { reviewed = options.approval.review({ ...decision, expectedToken: head?.token ?? null }, 'plan'); } catch (error) { throw refused(error, plan.name); }
    const approval = (): Omit<PlanBuildApproval, 'approvedAt'> => ({
      approvalId, planId, revision: latest, sha256: input.sha256, selected: effect.ticked, moved: effect.moved,
      cancelled: [...new Set(cancelled.map((item) => item.key))], blueprintFile: effect.copy, repo: repo.name,
    });
    let cancelled: ReturnType<typeof cancel> = [];
    const readback = handOver(plan.name, () => options.approval.approve({
      ...decision, expectedToken: reviewed.review!.token, selected: effect.selection,
    }, 'plan', new Set(effect.replace.map((item) => item.entryId))), () => {
      cancelled = cancel(plan.name, effect.replace, keys);
      recordOnce(planId, approval(), () => interruptedWords(plan.name));
    });
    cancelled = cancel(plan.name, effect.replace, keys);
    const handed = handedOver(readback, titles, new Map());
    const result = recordOnce(planId, approval(), () => approvalWords(plan.name, handed, cancelled.map((item) => ({ key: item.key, title: titles.get(item.key) ?? item.title })), failedAgain, false));
    return { approval: result.approval, handedOver: handed, cancelled, again: false, words: result.words };
  }

  /** Intake's approval, with its refusals in the owner's words. An
   * interrupted enqueue still cancels what the approval replaces and
   * records it, so GC finishes it at its next start. */
  function handOver(planName: string, run: () => IntakeReadback, interrupted: () => void): IntakeReadback {
    try {
      return run();
    } catch (error) {
      if (error instanceof IntakePartialFailure) {
        interrupted();
        throw new BuildHandoffError('build_interrupted', 'GC was interrupted while handing the heists over. It finishes them at its next start, or now if you approve again with the same ticks. Nothing is handed over twice.');
      }
      if (error instanceof IntakeError && error.code === 'intake_output_bounds') {
        throw new BuildHandoffError('build_too_large', 'These heists carry more of the plan than GC hands over in one approval: tick fewer heists, approve them, then approve the rest.');
      }
      throw refused(error, planName);
    }
  }

  function finishInterrupted(): readonly { readonly planId: string; readonly approvalId: string; readonly error: string | null }[] {
    const finished: { planId: string; approvalId: string; error: string | null }[] = [];
    for (const summary of ledger.listPlans()) {
      if (summary.status === 'archived') continue;
      const repo = repoOf(summary.id);
      if (repo === null) continue;
      const state = stateOf(repo.path, summary.id);
      const index = state.reviews.length - 1;
      if (index < 0) continue;
      const newest = state.reviews[index]!;
      const recorded = ledger.listPlanBuildApprovals(summary.id).find((item) => item.approvalId === newest.requestId);
      const shown = ledger.getPlanBlueprint(summary.id, approvalRevision(newest.requestId));
      const keys = shown.format === 2 ? (shown.document.build?.heists ?? []).map((heist) => heist.key) : [];
      if (!isOpen(state, index, keys, recorded)) continue;
      try {
        finish(summary.id, repo, state, index, recorded);
        finished.push({ planId: summary.id, approvalId: newest.requestId, error: null });
      } catch (error) {
        finished.push({ planId: summary.id, approvalId: newest.requestId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return finished;
  }

  return { view, limits, approve, repository, finishInterrupted };
}

/** The words of an approval an interruption cut off. */
function interruptedWords(planName: string): string {
  return `The build plan for ${planName} was approved on the Plan page, and GC was interrupted while handing it over: it finishes at its next start.`;
}

/** An intake refusal in the owner's words where it has some (a full
 * history), else its words and status under one code. Anything else is
 * GC's own failure. */
function refused(error: unknown, planName: string): unknown {
  if (error instanceof IntakeError) {
    if (error.code === 'intake_storage_error' && /verification bound/u.test(error.message)) {
      return new BuildHandoffError('build_history_full', `GC can't record more approvals of ${planName}: its record of them is full. Ask Margo to start a new plan from this Blueprint.`);
    }
    if (error.code === 'intake_stale_revision' || (error.code === 'intake_invalid_request' && /cannot be reopened/u.test(error.message))) {
      return new BuildHandoffError('build_overtaken', `Another approval of ${planName} went through a moment ago: read the plan again, then approve what is left.`);
    }
    return new BuildHandoffError('build_refused', error.message, { intake: error.code }, error.status);
  }
  return error;
}
