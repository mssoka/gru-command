import { INTAKE_SOURCE_POLICY, freezeDecision, type Accepted, type IntakeApprovalService, type PlanApprovalRecords } from '../intake/approval.js';
import { validatePlan } from '../intake/planner.js';
import type { IntakeService } from '../intake/service.js';
import { INTAKE_MAX_AGGREGATE_BYTES } from '../intake/sources.js';
import { canonical, digest, IntakeError, type FrozenIntakeEntry, type Proposal, type Snapshot } from '../intake/types.js';
import type { PipelineService } from '../dispatch/pipeline.js';
import { persistedTaskProfile, profileFromBriefing, TaskProfileError } from '../game-dev.js';
import type { LedgerApi } from '../ledger/api.js';
import type { PipelineEntryRecord } from '../ledger/pipeline.js';
import type { LogLevel } from '../logger.js';
import { conflictLeftAsIs, describePlanAnswer, PlanError, type PlanBuildApproval, type PlanHandOver, type PlanRecord, type PlanView, type PlanViewQuestion } from '../ledger/plans.js';
import type { TaskProfileChoice } from '../task-profiles.js';
import type { BlueprintDocument, BuildHeistProfileName, BuildPlan } from './blueprint-doc.js';
import { isBoardCard, boardReleasesOf, unknownBoardReleases, type PendingBoardChoice } from './board.js';
import { BUILD_HEIST_PROFILES } from './profile-names.js';
import { droppedNewest, handOverDead, takeOutHeistId, takenOutKey, type BuildApproved, type BuildDropped, type BuildHeistChange, type BuildHeistView, type BuildLimit, type BuildView, type HandedOver, type NewRepositoryView, type RepoCreating } from './build-status-types.js';
import { NewRepoError, suggestRepoName, type NewRepoCheck, type NewRepoService, type NewRepoStep } from './new-repo.js';

import { noteOnName, type PlanNote } from './notes.js';
import { buildHolds, dashedHeistSteps, joinNames, type BuildHold } from './build-plan.js';
import {
  alreadyWords,
  approvalEffect,
  approvalWords,
  BUILD_REFUSAL_WORDS,
  boardPress,
  buildFactsOf,
  gameRepoProposalWords,
  heldRefusal,
  isAgreeBodyRefusal,
  isBodyRefusal,
  readAgreeBody,
  readApproveBody,
  AGREE_WORDS,
  agreeRefusal,
  agreeStanding,
  replacedWords,
  tickKind,
  versionChanges,
  type ApproveBody,
  type ApproveRepository,
  type BuildFacts,
  type BuildHandover,
  type BoardPress,
  type BoardViewFacts,
  type PressedBoard,
} from './build-rules.js';
import {
  BLUEPRINT_FILE_HEIST,
  BLUEPRINT_FILE_TITLE,
  blueprintFilePath,
  PLAN_BRIEFING_MAX_BYTES,
  planBuildCapture,
  planBuildIntakePlan,
  planChanges,
  planChangeLines,
  applyHeistProfiles,
  isTakeOutBriefing,
  planEntryIdentity,
  planHeistTooLargeWords,
  planIntakeId,
  planVersionIdentities,
  renderPlanHeistBriefing,
  sameHeistIdentity,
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
  agree_no_blueprint: 409,
  agree_cards_waiting: 409,
  agree_notes_waiting: 409,
  agree_no_build_plan: 409,
  agree_answers_since: 409,
  agree_redraw: 409,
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
    | 'getPlanView' | 'getPlanBlueprint' | 'planBuildSource' | 'recordPlanBuildApproval' | 'listPlanBuildApprovals' | 'planBuildState' | 'recordPlanNotice' | 'answerPlanQuestion'
    | 'listApprovedIntakeReviews' | 'getJob' | 'planConflictHeld' | 'heldPlanConflictKey' | 'planConflictRaisers' | 'addJobAmendment' | 'effectiveContract' | 'recordPlanBuildAmended' | 'holdPlanHandOvers'
    | 'recordPlanRepoCreated' | 'recordPlanRepoFailed' | 'latestPlanRepoFailure' | 'planRepoCreation' | 'latestJobEvent'
    | 'agreePlanBlueprint' | 'planBlueprintAgreeable' | 'planBlueprintAgreedFrom' | 'atomically'>;
  readonly intake: Pick<IntakeService, 'previewPlan' | 'workflow' | 'previewRequestFolder' | 'holdPreview' | 'markPreviewRefused'>;
  readonly approval: Pick<IntakeApprovalService, 'preparePlan' | 'commitPlan'>;
  readonly pipeline: Pick<PipelineService, 'entry' | 'cancel' | 'assess' | 'atomically'>;
  /** The path of a managed repository, by its name; null when the name is
   * not one now. */
  readonly repoPath: (name: string) => string | null;
  /** The plan whose planner turn is running, or null. */
  readonly busy: () => string | null;
  /** A FEED row (routing `fyi`), posted once per id, inside the approval's
   * transaction, or the agreement's (#808): its listeners hear of it after
   * the commit. */
  readonly notify: (row: { readonly id: string; readonly kind: BuildFeedKind; readonly title: string }) => void;
  /** Who merges a pull request in a managed repository, by its name: GC
   * once Perkins passed it (`[merge.repos]` says "reviewed" and GC has not
   * stopped merging there), else the owner. Absent: the owner. */
  readonly mergedBy?: (repo: string) => 'owner' | 'gc';
  /** Creates the repository of a plan that has none, inside its approval
   * (src/plans/new-repo.ts). Without it such a plan can't be built. */
  readonly newRepo?: Pick<NewRepoService, 'check' | 'create'>;
  /** Explicit game-dev mode and its selectable heist profiles, from config.
   * Absent means every plan is software. */
  readonly gameDev?: {
    readonly isGameRepo: (repo: string | null) => boolean;
    /** Whether `[game_dev] repos` in config.toml lists a repository, as
     * against GC counting it one for a game plan: a game plan's new
     * repository that config does not list gets the proposal to add it. */
    readonly listedInConfig?: (repo: string) => boolean;
    readonly profileChoices: readonly TaskProfileChoice[];
  };
  /** How long intake's preview of an approval may take; 60 s when absent. */
  readonly previewTimeoutMs?: number;
  readonly now?: () => Date;
  /** Where preview marker failures are reported without masking the press's
   * own refusal. */
  readonly log?: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}

export type {
  BuildApproved, BuildDropped, BuildHeistView, BuildLimit, BuildLimitKind, BuildView, HandedOver, NewRepositoryView, RepoCreating,
} from './build-status-types.js';

/** The FEED rows the Plan page's presses post: an approval of the build,
 * and the owner agreeing the Blueprint (#808). */
export type BuildFeedKind = 'plan-build-approved' | 'plan-blueprint-agreed';

/** The owner agreed the Blueprint on the Plan page (#808): the version that
 * is agreed now. */
export interface BlueprintAgreed {
  readonly revision: number;
}

export interface BuildHandoff {
  view(planId: string): BuildView;
  /** The owner agrees the newest version on the Plan page (#808,
   * `POST /api/plans/:id/blueprint/agree`): GC writes the next version
   * itself, agreed, and starts no planner turn. */
  agree(planId: string, body: Readonly<Record<string, unknown>>): BlueprintAgreed;
  /** The newest version's limits in words: what Margo reads in her turn and
   * in the answer to her Blueprint. Empty without a build plan. */
  limits(planId: string): readonly BuildLimit[];
  approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved>;
  /** Before the press, only reading: whether GC can create the plan's
   * repository under `name` (on `host`, or the one it would choose; under
   * `owner`, or the one the marker pins, else the signed-in account). */
  repository(planId: string, name: string, host: string | null, owner?: string | null): Promise<NewRepoCheck>;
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
function approvalIdOf(input: ApproveBody, after: string | null, profiles: Readonly<Record<string, BuildHeistProfileName>>): string {
  const normalized = {
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    ...(input.decision === undefined ? {} : { decision: { key: input.decision.key, optionId: input.decision.optionId, note: input.decision.note, cardRevision: input.decision.cardRevision } }),
  };
  return `v${input.revision}-${digest(canonical({ sha256: input.sha256, selected: [...input.selected].sort(), blueprintFile: input.blueprintFile, after, ...normalized })).slice(0, 16)}`;
}

function cardsOf(questions: readonly PlanViewQuestion[]): Parameters<typeof buildHolds>[1] {
  return questions.map((question) => ({
    key: question.key, status: question.status, changedSinceBlueprint: question.changedSinceBlueprint,
    card: {
      kind: question.card.kind,
      ...(question.card.conflict === undefined ? {} : { conflict: { part: question.card.conflict.part } }),
      ...(question.card.board === undefined ? {} : { board: { releases: [...question.card.board.releases] } }),
    },
  }));
}

/** The plan's cards with a pending board decision treated as the answer the
 * approval will record inside its transaction, for the holds the preview and
 * the rules compute (#745). */
function withPendingBoardDecision(questions: readonly PlanViewQuestion[], decision: NonNullable<ApproveBody['decision']>): readonly PlanViewQuestion[] {
  return questions.map((question) => question.key === decision.key
    ? { ...question, status: 'answered', answer: { kind: 'option', optionId: decision.optionId }, note: decision.note, changedSinceBlueprint: false }
    : question);
}

/** Refuses an open or parked board whose released heists are no longer all
 * in this build plan (#745): a stale release is a loud refusal at approval,
 * never a silent hold loss. */
function refuseStaleBoardReleases(questions: readonly PlanViewQuestion[], build: BuildPlan): void {
  const heistKeys = build.heists.map((heist) => heist.key);
  for (const question of questions) {
    if (question.status !== 'open' || !isBoardCard(question.card)) continue;
    const unknown = unknownBoardReleases(boardReleasesOf(question.card), heistKeys);
    if (unknown.length > 0) {
      throw new PlanError('plan_board_releases',
        `the board "${question.card.question}" releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan has no heist for: ask for another take on the board, so Margo names heists this build plan has`);
    }
  }
}

/** Checks a board decision against the plan's cards and build plan (#745):
 * the card is a board, its revision is the one shown, the option is one of
 * its own, and every released heist is in the build plan. Returns the pending
 * choice the build source reads. */
function verifyBoardDecision(questions: readonly PlanViewQuestion[], decision: NonNullable<ApproveBody['decision']>, build: BuildPlan, resent: boolean): PendingBoardChoice {
  const question = questions.find((candidate) => candidate.key === decision.key);
  if (question === undefined || !isBoardCard(question.card)) {
    throw new PlanError('plan_invalid', `decision.key must name a decision board of this plan: "${decision.key}" is no board card`);
  }
  if (question.status === 'withdrawn') {
    throw new PlanError('question_withdrawn', `question "${decision.key}" was withdrawn and no longer needs an answer`);
  }
  // A board is decided once (#745 review): only the approval that decided
  // it, sent again, carries its choice a second time, and only while that
  // is still the answer (#819).
  const stillChosen = question.answer?.kind === 'option' && question.answer.optionId === decision.optionId && question.note === decision.note;
  if (question.status === 'answered' && !(resent && stillChosen)) {
    const said = question.answer === null ? '' : describePlanAnswer(question.card, question.answer);
    throw new PlanError('question_answered',
      `The board “${question.card.question}” is already decided: ${said}${question.note === null ? '' : ` (note: ${question.note})`}. A different choice needs a new board: ask Margo for one.`);
  }
  if (question.cardRevision !== decision.cardRevision) {
    throw new PlanError('question_changed',
      `question "${decision.key}" is not the card that was shown (it is at revision ${question.cardRevision}, not ${decision.cardRevision}): show the card as it is now and answer that`);
  }
  if (!question.card.options.some((option) => option.id === decision.optionId)) {
    throw new PlanError('plan_invalid', `decision.optionId must be one of: ${question.card.options.map((option) => option.id).join(', ')}`);
  }
  const unknown = unknownBoardReleases(boardReleasesOf(question.card), build.heists.map((heist) => heist.key));
  if (unknown.length > 0) {
    throw new PlanError('plan_board_releases',
      `the board "${question.card.question}" releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan has no heist for: ask for another take on the board, so Margo names heists this build plan has`);
  }
  return { key: decision.key, optionId: decision.optionId, note: decision.note };
}

/** The board an approval records a choice on, with the heists it releases. */
function pressedBoard(decision: NonNullable<ApproveBody['decision']>, questions: readonly PlanViewQuestion[]): PressedBoard {
  return { key: decision.key, releases: boardReleasesOf(questions.find((question) => question.key === decision.key)?.card) };
}

/** An approval that records a board choice hands over every released heist
 * that has not started, so the choice and its heists go together (#745).
 * The press ticks one handed over before by itself (`boardPress`); one
 * never handed over, or that stopped, the owner ticks (`asked`). One that
 * can't go now says why. */
function requireReleasedTicks(press: BoardPress, releases: readonly string[], asked: ReadonlySet<string>, titles: ReadonlyMap<string, string>): void {
  if (press.blocked.size > 0) {
    throw new BuildHandoffError('build_selection', [...press.blocked].map(([key, why]) => `${titles.get(key) ?? key}: ${why}`).join(' '), { heists: [...press.blocked.keys()] });
  }
  const missing = releases.filter((key) => ['build', 'again'].includes(tickKind(press.facts, key) ?? '') && !asked.has(key));
  if (missing.length === 0) return;
  const names = missing.map((key) => titles.get(key) ?? key);
  throw new BuildHandoffError('build_selection',
    `${joinNames(names)} ${missing.length === 1 ? 'waits' : 'wait'} on the board's choice: tick ${missing.length === 1 ? 'it' : 'them'} too, so the choice and ${missing.length === 1 ? 'its heist' : 'its heists'} go together.`,
    { heists: missing });
}

/** Refuses heists going now that a card holds (an open question, or an
 * answer given after the version), or a limit; and the copy over its
 * limit. Checked before the preview and again in the write, in the shared
 * rules' words (`heldRefusal`, the words the Blueprint page shows). */
function refuseHeld(holds: readonly BuildHold[], questions: readonly PlanViewQuestion[], limits: readonly BuildLimit[], going: ReadonlySet<string>, titles: ReadonlyMap<string, string>, copy: boolean): void {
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

/** Refuses by name a heist going that a dashed step holds, should no
 * card's hold have named it (`buildHolds` holds every one): it has no
 * identity and no slice, and intake would refuse its briefing anyway
 * (#787). Before intake reads anything. */
function refuseDashed(doc: BlueprintDocument, going: ReadonlySet<string>, titles: ReadonlyMap<string, string>): void {
  const dashed = dashedHeistSteps(doc);
  const held = [...titles.keys()].filter((key) => going.has(key) && dashed.has(key));
  if (held.length === 0) return;
  throw new BuildHandoffError('build_held', BUILD_REFUSAL_WORDS.dashed(held.map((key) => ({ title: titles.get(key) ?? key, steps: dashed.get(key)!.map((step) => step.title) }))), { heists: held });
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


/** What a version's limits are measured with: the workflow, the repository,
 * and by intake heist id the frozen briefing of the work it changes (a
 * started heist's base, or a dropped heist's, under its take-out id). */
export interface LimitContext {
  readonly builtBefore?: ReadonlyMap<string, string>;
  readonly takeOuts?: readonly { readonly key: string; readonly title: string }[];
  /** The approval that made the bases, when a reader keeps limits by it. */
  readonly approvalId?: string;
  /** Explicit game-dev repository mode for validating plan profiles. */
  readonly gameDev?: boolean;
}

/** What is too large to hand over in a version, the answers counted, a
 * started heist measured with what changed since it was built and a
 * dropped started one with its take-out. The approval of every heist that
 * fits its own bound is measured by intake's own freezeDecision, on a
 * proposal that differs from the press's only in ids of the same length:
 * the press refuses exactly what this calls too large. */
export function approvalLimits(source: PlanBuildSource, measure: Measure, context: LimitContext = {}): readonly BuildLimit[] {
  const setUp = setUpLimit(source);
  const size = sizeLimitsOf(source, measure, context);
  return setUp === null ? size : [setUp, ...size];
}

/** What is too large to hand over in a version, the answers counted. A
 * heist a dashed step holds (a draft's, while its card waits) is not
 * measured: no slice is made for it, the card that holds it says why
 * (`buildHolds`), and it is measured once its step is drawn. */
function sizeLimitsOf(source: PlanBuildSource, measure: Measure, context: LimitContext = {}): readonly BuildLimit[] {
  const capture = planBuildCapture(source);
  const dashed = dashedHeistSteps(source.document);
  const keys = (source.document.build?.heists ?? []).map((heist) => heist.key);
  const answers = 'The answers are too long for a minion to read whole: fold them into the Blueprint.';
  const plain = capture.snapshots.filter((snapshot) => !snapshot.id.startsWith('decision-'));
  const raw = (snapshots: readonly Snapshot[]): number => snapshots.reduce((total, snapshot) => total + Buffer.byteLength(snapshot.raw), 0);
  if (raw(capture.snapshots) > INTAKE_MAX_AGGREGATE_BYTES) {
    return [raw(plain) <= INTAKE_MAX_AGGREGATE_BYTES
      ? { kind: 'answers', heists: keys, words: answers }
      : { kind: 'plan', heists: keys, words: 'The plan is too long to hand to the minions in one piece: shorten the Blueprint.' }];
  }
  // As intake's preview reads it, with stand-ins as long as the real ids.
  const takeOuts = context.takeOuts ?? [];
  const plan = validatePlan(planBuildIntakePlan(source, capture, takeOuts), capture, { gameDev: context.gameDev === true });
  const requestId = `v${source.revision}-${'0'.repeat(16)}`;
  const intakeId = planIntakeId(source.planId, requestId);
  const revisionId = '0'.repeat(64);
  const approval = { intakeId, requestId, revisionId, selected: plan.heists.map((heist) => heist.id).sort() };
  const beforeOf = (heistId: string): string | undefined => context.builtBefore?.get(heistId);
  const render = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): string => {
    const builtBefore = beforeOf(heist.id);
    return renderPlanHeistBriefing({ proposal: { snapshots: [...snapshots], workflow: measure.workflow }, heist, sourcePolicy: INTAKE_SOURCE_POLICY, approval, ...(builtBefore === undefined ? {} : { builtBefore }) });
  };
  const bytes = (snapshots: readonly Snapshot[], heist: (typeof plan.heists)[number]): number => Buffer.byteLength(render(snapshots, heist));
  const limits: BuildLimit[] = [];
  const byAnswers: string[] = [];
  const fit: string[] = [];
  for (const heist of plan.heists) {
    if (dashed.has(heist.id)) continue;
    const size = bytes(capture.snapshots, heist);
    if (size <= PLAN_BRIEFING_MAX_BYTES) {
      fit.push(heist.id);
    } else if (heist.id === BLUEPRINT_FILE_HEIST) {
      limits.push({ kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' });
    } else if (takenOutKey(heist.id) !== null) {
      limits.push({ kind: 'heist', heists: [heist.id], words: planHeistTooLargeWords({ title: heist.title, bytes: size, takeOut: true }) });
    } else if (beforeOf(heist.id) !== undefined && !isTakeOutBriefing(beforeOf(heist.id)!)) {
      limits.push({ kind: 'heist', heists: [heist.id], words: planHeistTooLargeWords({ title: heist.title, bytes: size, followUp: true }) });
    } else if (bytes(plain, heist) <= PLAN_BRIEFING_MAX_BYTES) {
      byAnswers.push(heist.id);
    } else {
      limits.push({ kind: 'heist', heists: [heist.id], words: `“${heist.title}” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.` });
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
    const builtOn = new Map([...context.builtBefore ?? new Map<string, string>()].filter(([id]) => fit.includes(id)).map(([id, briefing]) => [id, {
      id: `intake-${revisionId}-${id}`, requestId: `intake-${revisionId}-${id}`, repoPath: measure.repoPath!, title: id, briefing, prerequisites: [],
    } as unknown as FrozenIntakeEntry]));
    try {
      freezeDecision(proposal, { repoPath: measure.repoPath, intakeId, requestId, revisionId, expectedToken: revisionId, selected: fit }, 'approved', accepted, builtOn, context.gameDev === true);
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

/** A build or change that waits: an approval cancels it once the plan drops
 * its heist, but never a take-out, which the owner approved. */
function changeWaiting(item: Handed): boolean {
  return waiting(item) && item.takeOut !== true;
}

/** The owner profile overrides recorded on the newest approval of this
 * revision, by heist key. */
function profileOverridesOf(state: BuildState, revision: number): Readonly<Record<string, BuildHeistProfileName>> {
  const newest = state.newest;
  if (newest === null || newest.revision !== revision || newest.profileOverrides === undefined) return {};
  return newest.profileOverrides as Readonly<Record<string, BuildHeistProfileName>>;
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
  /** Dropped started heists whose work it takes out. */
  readonly takeOuts: readonly string[];
  /** Ticked heists whose change goes to their held minion in place. */
  readonly amends: readonly string[];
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
  const log = options.log ?? (() => {});
  /** A game plan: the owner marked it a game when starting it with no
   * repository (owner ruling 2026-12-19), or its repository is a game
   * repository. */
  const isGamePlan = (plan: Pick<PlanRecord, 'repo' | 'game'>): boolean =>
    options.gameDev !== undefined && (plan.game === true || options.gameDev.isGameRepo(plan.repo));
  /** One approval of a plan at a time. */
  const queues = new Map<string, Promise<unknown>>();
  /** The repositories GC is creating now, by plan. */
  const creating = new Map<string, RepoCreating>();

  function handedOf(item: PlanHandOver): Handed {
    const row = options.pipeline.entry(item.entryId);
    if (row === null) throw new BuildHandoffError('build_refused', BUILD_REFUSAL_WORDS.entryMissing(item.entryId), {}, 500);
    const dead = handOverDead(row.state, ledger.getJob(row.jobId ?? item.entryId)?.status);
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

  /** The build profile a hand-over ran on (#799), from what GC recorded
   * for it: its entry's profile, else its briefing's, else its job's
   * recorded assignment; only a build heist profile counts. */
  function profileRanOn(item: Handed | undefined): BuildHeistProfileName | null {
    if (item === undefined || item.takeOut === true) return null;
    const jobId = item.row.jobId ?? item.entryId;
    const profile = item.row.profile ?? profileFromBriefing(item.row.briefing) ?? persistedTaskProfile(options.ledger, jobId)?.profile ?? null;
    return profile !== null && (BUILD_HEIST_PROFILES as readonly string[]).includes(profile) ? profile as BuildHeistProfileName : null;
  }

  function entriesOf(state: BuildState, key: string): readonly Handed[] {
    return state.handed.filter((item) => item.key === key);
  }

  /** The newest live started entry of `key`: the base a change changes. */
  function baseOf(state: BuildState, key: string): Handed | undefined {
    return [...entriesOf(state, key)].reverse().find((item) => !item.dead && item.started);
  }

  /** The started work of a dropped heist that still stands, given its newest
   * live hand-over: none when it came back and was dropped again after a
   * take-out started, as only that take-out is left (#814). */
  function droppedBaseOf(state: BuildState, key: string, newest: Handed): Handed | undefined {
    const base = baseOf(state, key);
    return base?.takeOut === true && newest.takeOut !== true ? undefined : base;
  }

  function jobOf(item: Handed): string | null {
    return item.row.jobId === null ? null : ledger.getJob(item.row.jobId)?.status ?? null;
  }

  function handoverOf(state: BuildState, identities: ReadonlyMap<string, string>, key: string): BuildHandover {
    const own = entriesOf(state, key);
    if (own.length === 0) return 'new';
    const newest = own.at(-1)!;
    if (newest.dead) return 'failed';
    if (!newest.started) {
      // Rule 3: a follow-up whose base died reads failed.
      const base = own.slice(0, -1).reverse().find((item) => newest.prerequisites.includes(item.entryId));
      if (base !== undefined && base.dead) return 'failed';
    }
    if (sameHeistIdentity(identities, key, newest.identity)) return 'handed-over';
    if (newest.started) return 'started';
    return 'changed';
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

  /** Heists whose not-started entries wait on any of `key`'s entries, near
   * or far, but `key` itself: a started base's waiters move onto its
   * follow-up (rule 7). */
  function movesOf(state: BuildState, key: string): readonly string[] {
    const names: string[] = [];
    for (const item of entriesOf(state, key)) {
      for (const other of waitingOn(state, item.entryId)) if (other.key !== key && !names.includes(other.key)) names.push(other.key);
    }
    return names;
  }

  /** Each heist of the build plan against what was handed over: the view's
   * heists, which the rules read too. */
  function heistsOf(state: BuildState, build: BuildPlan, identities: ReadonlyMap<string, string>, changes: ReadonlyMap<string, readonly BuildHeistChange[]> = new Map(), raising: ReadonlySet<string> = new Set(), overrides: Readonly<Record<string, BuildHeistProfileName>> = {}): readonly BuildHeistView[] {
    return build.heists.map((heist): BuildHeistView => {
      const current = state.current.get(heist.key);
      const base = baseOf(state, heist.key);
      const handover = handoverOf(state, identities, heist.key);
      const profile = overrides[heist.key] ?? heist.profile;
      return {
        key: heist.key, title: heist.title, handover,
        ...(profile === undefined ? {} : { profile }),
        entry: current === undefined ? null : { id: current.entryId, state: current.row.state, job: jobOf(current) },
        base: base === undefined ? null : { id: base.entryId, job: jobOf(base), ...(base.takeOut === true ? { takeOut: true as const } : {}) },
        changes: changes.get(heist.key) ?? [],
        moves: movesOf(state, heist.key),
        ...(amendBaseOf(state, heist.key, handover, raising) === undefined ? {} : { amend: true as const }),
      };
    });
  }

  /** The held or working job a raising heist's change goes to in place
   * (#693 phase 6), or undefined when it gets an ordinary follow-up or a new
   * try: its base merged takes no amendment (#817). */
  function amendBaseOf(state: BuildState, key: string, handover: BuildHandover, raising: ReadonlySet<string>): Handed | undefined {
    if ((handover !== 'started' && handover !== 'changed') || !raising.has(key)) return undefined;
    const base = baseOf(state, key);
    return base === undefined || base.takeOut === true || jobOf(base) === 'merged' ? undefined : base;
  }

  /** The heists whose newest version is drawn from an answered conflict
   * card, whether their job is still working or already held. */
  function raisingKeys(planId: string): ReadonlySet<string> {
    return new Set(ledger.planConflictRaisers(planId).map((raiser) => raiser.heistKey));
  }

  /** The dropped heists that started, with the live started work a take-out
   * takes out. */
  function droppedStartedOf(state: BuildState, build: BuildPlan): readonly { readonly key: string; readonly title: string; readonly base: Handed; readonly newest: Handed; readonly takeOut: boolean }[] {
    const inPlan = new Set(build.heists.map((heist) => heist.key));
    const keys = [...new Set(state.handed.map((item) => item.key))];
    return keys.flatMap((key) => {
      if (key === BLUEPRINT_FILE_HEIST || inPlan.has(key)) return [];
      const newest = droppedNewest(entriesOf(state, key), (item) => item);
      if (newest === undefined) return [];
      if (newest.takeOut === true && jobOf(newest) === 'merged') return [];
      const base = droppedBaseOf(state, key, newest);
      if (base === undefined) return [];
      return [{ key, title: base.title, base, newest, takeOut: newest.takeOut === true }];
    });
  }

  /** The heists handed over that the build plan no longer has, alive. */
  function droppedOf(state: BuildState, build: BuildPlan, sameWork: ReadonlyMap<string, readonly string[]> = new Map()): readonly BuildDropped[] {
    const inPlan = new Set(build.heists.map((heist) => heist.key));
    const keys = [...new Set(state.handed.map((item) => item.key))];
    return keys.flatMap((key) => {
      if (key === BLUEPRINT_FILE_HEIST || inPlan.has(key)) return [];
      const newest = droppedNewest(entriesOf(state, key), (item) => item);
      if (newest === undefined) return [];
      // A finished take-out settles the dropped heist: the view and page
      // stop showing it (status already leaves it).
      if (newest.takeOut === true && jobOf(newest) === 'merged') return [];
      const base = droppedBaseOf(state, key, newest);
      const chosen = base ?? newest;
      return [{ key, title: chosen.title, entryId: chosen.entryId, started: base !== undefined, moves: movesOf(state, key), sameWork: sameWork.get(key) ?? [], takeOut: newest.takeOut === true, ...(base !== undefined && entriesOf(state, key).some(changeWaiting) ? { changeWaits: true as const } : {}) }];
    });
  }

  /** The frozen briefing of a kept hand-over entry, or null when its record
   * can't be read. */
  function briefingOf(planId: string, item: Handed): string | null {
    return handedOverEntry(planId, item.key, item.entryId)?.entry.briefing ?? null;
  }

  /** What changed from each heist's current entry (what the owner approved
   * last) to this version, in the owner's words. */
  function changesOf(planId: string, state: BuildState, source: PlanBuildSource, build: BuildPlan, identities: ReadonlyMap<string, string>): ReadonlyMap<string, readonly BuildHeistChange[]> {
    const capture = planBuildCapture(source);
    const plan = planBuildIntakePlan(source, capture);
    const workflow = options.intake.workflow();
    const dashed = dashedHeistSteps(source.document);
    const out = new Map<string, readonly BuildHeistChange[]>();
    for (const heist of build.heists) {
      const current = state.current.get(heist.key);
      // A heist a dashed step holds has no slice to compare yet: the card
      // that holds it says why, and its change is listed once it is drawn.
      if (current === undefined || dashed.has(heist.key) || sameHeistIdentity(identities, heist.key, current.identity)) {
        out.set(heist.key, []);
        continue;
      }
      const before = briefingOf(planId, current);
      const intakeHeist = plan.heists.find((entry) => entry.id === heist.key);
      const isBuild = (briefing: string | null): boolean => {
        if (briefing === null) return false;
        try {
          const parsed = JSON.parse(briefing) as { readonly plan?: { readonly requirements?: unknown } };
          return Array.isArray(parsed.plan?.requirements);
        } catch { return false; }
      };
      if (before === null || !isBuild(before) || intakeHeist === undefined) {
        out.set(heist.key, []);
        continue;
      }
      const approval = { intakeId: planIntakeId(planId, 'changes'), requestId: 'changes', revisionId: '0'.repeat(64), selected: [heist.key] };
      const after = renderPlanHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow }, heist: intakeHeist, sourcePolicy: INTAKE_SOURCE_POLICY, approval });
      out.set(heist.key, planChanges(before, after));
    }
    return out;
  }

  function coversOfBriefing(briefing: string | null): readonly string[] {
    if (briefing === null) return [];
    try {
      const parsed = JSON.parse(briefing) as { readonly plan?: { readonly requirements?: readonly { readonly id?: unknown }[] } };
      const requirements = parsed.plan?.requirements ?? [];
      return requirements.map((requirement) => requirement.id).filter((id): id is string => typeof id === 'string');
    } catch { return []; }
  }

  function sameWorkOf(planId: string, state: BuildState, build: BuildPlan): ReadonlyMap<string, readonly string[]> {
    const out = new Map<string, readonly string[]>();
    for (const dropped of droppedStartedOf(state, build)) {
      const built = new Set(coversOfBriefing(briefingOf(planId, dropped.base)));
      out.set(dropped.key, build.heists.filter((heist) => heist.covers.some((id) => built.has(id))).map((heist) => heist.key));
    }
    return out;
  }

  /** What measures a version's heists with what changed since they were
   * built, and a dropped started heist with its take-out. */
  function limitContext(planId: string, state: BuildState, build: BuildPlan): LimitContext {
    const builtBefore = new Map<string, string>();
    for (const heist of build.heists) {
      const base = baseOf(state, heist.key);
      const briefing = base === undefined ? null : briefingOf(planId, base);
      if (briefing !== null) builtBefore.set(heist.key, briefing);
    }
    const dropped = droppedStartedOf(state, build).filter((item) => !item.takeOut);
    for (const item of dropped) {
      const briefing = briefingOf(planId, item.base);
      if (briefing !== null) builtBefore.set(takeOutHeistId(item.key), briefing);
    }
    return { builtBefore, takeOuts: dropped.map((item) => ({ key: item.key, title: item.title })) };
  }

  /** What a plan's build view says now that the rules read (`buildFactsOf`,
   * `boardPress`), as the page reads it. */
  function viewFactsOf(planId: string, state: BuildState, build: BuildPlan, identities: ReadonlyMap<string, string>, holds: readonly BuildHold[], limits: readonly BuildLimit[]): BoardViewFacts {
    return { heists: heistsOf(state, build, identities, new Map(), raisingKeys(planId)), dropped: droppedOf(state, build), holds, limits, approvals: ledger.listPlanBuildApprovals(planId) };
  }

  /**
   * What an approval does, as the rules decide it (`approvalEffect`),
   * joined to the plan's entries: it cancels the not-started entries of
   * each heist that goes again (ticked or moved), of each the plan dropped,
   * and the copy's when the copy goes again. The rules' refusal, by name.
   */
  function effectOf(state: BuildState, facts: BuildFacts, identities: ReadonlyMap<string, string>, ticked: ReadonlySet<string>, copyWanted: boolean, recordsDecision = false): Effect {
    const copy = copyWanted && handoverOf(state, identities, BLUEPRINT_FILE_HEIST) !== 'handed-over';
    const decided = approvalEffect(facts, ticked, copy, recordsDecision);
    if (decided.refusal !== null) {
      throw new BuildHandoffError(decided.refusal.code, decided.refusal.words, decided.refusal.heists.length === 0 ? {} : { heists: decided.refusal.heists });
    }
    const goes = new Set([...decided.going, ...decided.cancels, ...decided.takeOuts, ...(copy ? [BLUEPRINT_FILE_HEIST] : [])]);
    const droppedKeys = new Set(facts.dropped.map((heist) => heist.key));
    return {
      ticked: decided.ticked, moved: decided.moved,
      selection: [...decided.going, ...decided.takeOuts.map(takeOutHeistId), ...(copy ? [BLUEPRINT_FILE_HEIST] : [])],
      copy,
      // Every approval clears a dropped heist's waiting change, even when
      // the dropped heist started and no take-out was ticked; a live
      // take-out of a started heist stays (it was already approved).
      replace: state.handed.filter((item) => waiting(item) && (goes.has(item.key) || (droppedKeys.has(item.key) && changeWaiting(item)))),
      amends: decided.ticked.filter((key) => facts.standing.get(key)?.amend === true),
      takeOuts: decided.takeOuts,
    };
  }
  /** What the plan keeps after an approval, oldest first: by heist, the
   * newest hand-over, the newest one that had started before it (what a
   * follow-up changes), and the newest merged one, which still stands when
   * that follow-up is binned (#817); a heist no longer in the plan only while
   * one of its hand-overs is alive. And whatever a kept entry that still
   * waits names, of any heist and however it ended: the status says what
   * that entry waits on. */
  function keptAfter(state: BuildState, cancelled: ReadonlySet<string>, added: readonly PlanHandOver[], inPlan: ReadonlySet<string>): readonly PlanHandOver[] {
    const all = [
      ...state.handed.filter((item) => !cancelled.has(item.entryId)),
      ...added.map((item) => ({ ...item, dead: false, started: false })),
    ];
    const keep = new Set<string>();
    for (const key of new Set(all.map((item) => item.key))) {
      const own = all.filter((item) => item.key === key);
      const newest = own.at(-1)!;
      if (key !== BLUEPRINT_FILE_HEIST && !inPlan.has(key) && own.every((item) => item.dead)) continue;
      keep.add(newest.entryId);
      const base = own.slice(0, -1).reverse().find((item) => item.started && !item.dead);
      if (base !== undefined) keep.add(base.entryId);
      // Merged work a merged take-out removed no longer stands.
      const merged = state.handed.filter((item) => item.key === key && jobOf(item) === 'merged').at(-1);
      if (merged !== undefined && merged.takeOut !== true) keep.add(merged.entryId);
      // The work a take-out under way takes out still stands if that fails.
      if (base?.takeOut === true) for (const item of own) if (base.prerequisites.includes(item.entryId)) keep.add(item.entryId);
      // Keep the base a live follow-up or take-out names even after it died,
      // so the hand-over still reads failed and the status finds it.
      if (!newest.dead) {
        const named = own.slice(0, -1).reverse().find((item) => newest.prerequisites.includes(item.entryId));
        if (named !== undefined) keep.add(named.entryId);
      }
    }
    // One pass is enough: an entry kept only here has ended (or this approval
    // cancels it), so nothing reads what it waited on.
    for (const item of all) {
      if (!keep.has(item.entryId) || item.dead || item.started) continue;
      for (const other of state.handed) if (item.prerequisites.includes(other.entryId)) keep.add(other.entryId);
    }
    return [...state.handed, ...added].filter((item) => keep.has(item.entryId)).map(({ key, title, entryId, identity, prerequisites, takeOut, approvalId }) => ({ key, title, entryId, identity, prerequisites, ...(takeOut === true ? { takeOut: true } : {}), approvalId }));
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
    const gameDev = isGamePlan(view.plan);
    const base = {
      planId,
      revision: view.blueprint?.revision ?? 0,
      shape: doc?.shape ?? null,
      sha256: doc?.build === null || doc === null ? null : buildPlanSha256(doc.build),
      repo: view.plan.repo,
      holds: doc === null ? [] : buildHolds(doc, cardsOf(view.questions)),
      approvals: ledger.listPlanBuildApprovals(planId),
      mergedBy: view.plan.repo === null ? 'owner' as const : options.mergedBy?.(view.plan.repo) ?? 'owner',
      notesWaiting: waitingNotes(view.notes).map((note) => ({ id: note.id, on: noteOnName(note.on) })),
      newRepository: newRepositoryOf(planId, view.plan),
      agree: agreeOf(view),
      ...(gameDev && options.gameDev !== undefined ? { gameDev: true as const, profiles: options.gameDev.profileChoices } : {}),
    };
    if (doc === null || doc.build === null) return { ...base, limits: [], heists: [], dropped: [], blueprintFile: { path, current: false } };
    const state = stateOf(planId);
    const overrides = profileOverridesOf(state, view.blueprint!.revision);
    const source = applyHeistProfiles(ledger.planBuildSource(planId, view.blueprint!.revision), overrides);
    const identities = planVersionIdentities(source);
    return {
      ...base, limits: approvalLimits(source, measureOf(planId), { ...limitContext(planId, state, doc.build), gameDev }),
      heists: heistsOf(state, doc.build, identities, changesOf(planId, state, source, doc.build, identities), raisingKeys(planId), overrides),
      dropped: droppedOf(state, doc.build, sameWorkOf(planId, state, doc.build)),
      blueprintFile: { path, current: handoverOf(state, identities, BLUEPRINT_FILE_HEIST) === 'handed-over' },
    };
  }

  function newRepositoryOf(planId: string, plan: { readonly name: string; readonly repo: string | null }): NewRepositoryView | null {
    const created = ledger.planRepoCreation(planId);
    if (plan.repo !== null && created === null) return null;
    return { suggested: suggestRepoName(plan.name), creating: creating.get(planId) ?? null, failure: ledger.latestPlanRepoFailure(planId), created };
  }

  async function repository(planId: string, name: string, host: string | null, owner: string | null = null): Promise<NewRepoCheck> {
    const { plan } = ledger.getPlanView(planId);
    if (plan.repo !== null) throw new BuildHandoffError('build_repository', `${plan.name} is built in ${plan.repo} already.`);
    if (options.newRepo === undefined) throw new BuildHandoffError('build_refused', 'this service does not create repositories', {}, 503);
    return options.newRepo.check({ planId, planName: plan.name, name, host, owner });
  }

  /** Create the plan's repository, inside its approval: the step it is on
   * is in the build view while it runs; how it ended is in the ledger, a
   * failure in one line for the page and FOR YOU. */
  async function createRepository(planId: string, planName: string, approvalId: string, wanted: ApproveRepository): Promise<{ readonly name: string; readonly path: string }> {
    const service = options.newRepo;
    if (service === undefined) throw new BuildHandoffError('build_no_repository', `${planName} has no repository yet, and this service does not create repositories.`);
    const progress = (step: NewRepoStep): void => {
      creating.set(planId, { approvalId, name: wanted.name, host: wanted.host, step, startedAt: creating.get(planId)?.startedAt ?? now().toISOString() });
    };
    progress('check');
    try {
      const made = await service.create({ planId, planName, approvalId, name: wanted.name, host: wanted.host, ...(wanted.owner === undefined ? {} : { owner: wanted.owner }) }, progress);
      ledger.recordPlanRepoCreated({ planId, approvalId, name: made.name, host: made.host, account: made.account, owner: made.owner, url: made.url, commit: made.commit, backup: made.backup, ci: made.ci }, now().toISOString());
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
      throw new BuildHandoffError('build_not_ready', BUILD_REFUSAL_WORDS.notesWaiting(waiting.map((note) => ({ id: note.id, on: noteOnName(note.on) }))), { notes: waiting.map((note) => note.id) });
    }
    return view;
  }

  function limits(planId: string): readonly BuildLimit[] {
    const view = ledger.getPlanView(planId);
    if (view.blueprint?.format !== 2 || view.blueprint.document.build === null) return [];
    const state = stateOf(planId);
    const source = applyHeistProfiles(ledger.planBuildSource(planId, view.blueprint.revision), profileOverridesOf(state, view.blueprint.revision));
    const gameDev = isGamePlan(view.plan);
    return approvalLimits(source, measureOf(planId), { ...limitContext(planId, state, view.blueprint.document.build), gameDev });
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
    const name = busyPlanName();
    if (name !== null) throw new BuildHandoffError('planner_working', BUILD_REFUSAL_WORDS.plannerWorking(name));
  }
  /** The name of the plan whose planner turn runs, or null. */
  function busyPlanName(): string | null {
    const busy = options.busy();
    if (busy === null) return null;
    let name = 'a plan';
    try { name = ledger.getPlanView(busy).plan.name; } catch { /* the busy plan's name is a courtesy */ }
    return name;
  }

  /** Why the owner can't agree the newest version on the page now, by an
   * agreed Blueprint's rules, in the words the press is refused with; null
   * when they let it through. `undefined` when there is nothing to agree:
   * no Blueprint document, or the newest version is agreed. A planner turn
   * is not one of them (#808 A1): nothing tells a page when another plan's
   * turn ends, so the view would keep Agree off after it; the press
   * refuses a turn, as the approval does, and the page says its own
   * plan's turn itself. */
  function agreeHeld(view: PlanView): { readonly code: BuildErrorCode | 'plan_archived'; readonly words: string } | null | undefined {
    const standing = agreeStanding(ledger.planBlueprintAgreeable(view.plan.id, { gameDev: isGamePlan(view.plan) }));
    if (standing.kind === 'nothing') return undefined;
    if (standing.kind === 'archived') return { code: 'plan_archived', words: AGREE_WORDS.archived(view.plan.name) };
    if (standing.kind === 'ready') return null;
    const { draft } = standing;
    const questions = new Map(view.questions.map((question) => [question.key, question.card.question]));
    const notes = new Map(view.notes.map((note) => [note.id, noteOnName(note.on)]));
    const refusal = agreeRefusal(view.plan.name, draft.revision, {
      cards: draft.cards.map((key) => questions.get(key) ?? key),
      notes: draft.notes.map((id) => ({ id, on: notes.get(id) ?? id })),
      answersSince: draft.answersSince.map((key) => questions.get(key) ?? key),
      noBuildPlan: draft.noBuildPlan,
      redraw: draft.redraw,
    });
    if (refusal === null) throw new Error(`plan ${view.plan.id}: version ${draft.revision} is held from being agreed, but no rule says why`);
    return refusal;
  }

  /** The build view's `agree`: whether the owner can agree the newest
   * version on the page, and GC's words when not (#808). */
  function agreeOf(view: PlanView): NonNullable<BuildView['agree']> | null {
    const held = agreeHeld(view);
    if (held === undefined) return null;
    return held === null ? { ready: true, words: null } : { ready: false, words: held.words };
  }

  /** The owner agrees the version they read on the Plan page (#808): GC
   * writes the next version itself, that version's document unchanged
   * but for `"shape": "agreed"`, with a line in the plan's conversation
   * and a FEED row, all in one transaction. No planner turn starts (owner
   * ruling 2026-12-19). The same press again writes nothing. Checked in
   * this order (A4): the body, an archived plan (the view's words), no
   * Blueprint document, a version too high, pressed again or already
   * agreed (200), a planner turn, a newer version, the agree rules, the
   * build plan's sha256. Synchronous: nothing runs between its checks and
   * its write. */
  function agree(planId: string, body: Readonly<Record<string, unknown>>): BlueprintAgreed {
    const input = readAgreeBody(body);
    if (isAgreeBodyRefusal(input)) {
      if (input.code === 'plan_invalid') throw new PlanError('plan_invalid', input.words);
      throw new BuildHandoffError(input.code, input.words);
    }
    const view = ledger.getPlanView(planId);
    const { plan } = view;
    if (plan.status === 'archived') throw new PlanError('plan_archived', AGREE_WORDS.archived(plan.name));
    if (view.blueprint === null || view.blueprint.format !== 2) throw new BuildHandoffError('agree_no_blueprint', AGREE_WORDS.noBlueprint(plan.name));
    const latest = view.blueprint.revision;
    if (input.revision > latest) throw new PlanError('plan_invalid', AGREE_WORDS.noVersion(plan.name, input.revision, latest));
    // Pressed again (the version GC agreed from the one read is the
    // newest), or pressed on an agreed version: the agreement stands, and a
    // retry after a lost reply hears so even while a turn runs (#808 A4).
    if (input.revision === latest - 1 && ledger.planBlueprintAgreedFrom(planId, latest) === input.revision) return { revision: latest };
    if (input.revision === latest && view.blueprint.document.shape === 'agreed') return { revision: latest };
    const busy = busyPlanName();
    if (busy !== null) throw new BuildHandoffError('planner_working', AGREE_WORDS.plannerWorking(busy));
    if (input.revision < latest) throw new BuildHandoffError('build_stale', AGREE_WORDS.stale(input.revision, latest, view.blueprint.document.shape === 'agreed'), { revision: latest, changes: [] });
    const held = agreeHeld(view);
    if (held !== null && held !== undefined) {
      if (held.code === 'plan_archived') throw new PlanError('plan_archived', held.words);
      throw new BuildHandoffError(held.code, held.words);
    }
    const build = view.blueprint.document.build;
    if (build === null || buildPlanSha256(build) !== input.sha256) throw new BuildHandoffError('build_changed', AGREE_WORDS.changed(latest));
    return ledger.atomically(() => {
      const written = ledger.agreePlanBlueprint(planId, latest, now().toISOString(), { gameDev: isGamePlan(plan) });
      if (written.again) return { revision: written.blueprint.revision };
      const words = AGREE_WORDS.agreed(plan.name, latest, written.blueprint.revision);
      ledger.recordPlanNotice(planId, words);
      options.notify({ id: `plan-blueprint-agreed-${planId}-${written.blueprint.revision}`, kind: 'plan-blueprint-agreed', title: words });
      return { revision: written.blueprint.revision };
    });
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
    const game = isGamePlan(plan);
    // Normalize owner profile choices before hashing the approval id: an
    // entry equal to the Blueprint's own profile is the same as omitting it.
    let inputBuild: BuildPlan | null = null;
    if (game && view.blueprint?.format === 2 && view.blueprint.revision === input.revision) {
      inputBuild = view.blueprint.document.build;
    } else if (game && input.revision >= 1) {
      try {
        const read = ledger.getPlanBlueprint(planId, input.revision);
        inputBuild = read.format === 2 ? read.document.build : null;
      } catch {
        inputBuild = null;
      }
    }
    const normalizedProfiles: Record<string, BuildHeistProfileName> = {};
    if (input.profiles !== undefined) {
      for (const [key, value] of Object.entries(input.profiles)) {
        const heist = inputBuild?.heists.find((entry) => entry.key === key);
        if (heist !== undefined && value === heist.profile) continue;
        normalizedProfiles[key] = value;
      }
    }
    // The same approval again: the newest one, with the same version,
    // sha256, ticks and copy choice. While all it handed over still stands,
    // it went through already (even after Margo wrote a newer version). A
    // heist it amended in place has no hand-over of its own from it, so
    // what each ticked heist stands on now counts too (#817). What it ticked
    // also has to read as it was handed over: a board's answer may have
    // changed since, there and back (#819). A board's own press only ever
    // carries its own choice, so for that one no later answer counts.
    const died = (item: Handed): boolean =>
      item.dead || state.handed.some((other) => other.key === item.key && item.prerequisites.includes(other.entryId) && other.dead);
    const same = newest !== null && newest.approvalId === approvalIdOf(input, newest.after, normalizedProfiles);
    if (same) {
      const own = state.handed.filter((item) => item.approvalId === newest.approvalId);
      const ticked = [...input.selected, ...(input.blueprintFile ? [BLUEPRINT_FILE_HEIST] : [])].flatMap((key) => state.current.get(key) ?? []);
      const reads = input.decision === undefined && view.blueprint?.revision === input.revision ? planVersionIdentities(applyHeistProfiles(ledger.planBuildSource(planId, input.revision), profileOverridesOf(state, input.revision))) : null;
      const stands = (item: Handed): boolean => !died(item) && (reads === null || sameHeistIdentity(reads, item.key, item.identity));
      if (!own.some(died) && ticked.every(stands)) return { approval: newest, handedOver: handedOver(own), cancelled: [], again: true, words: alreadyWords(plan.name) };
    }
    if (seen !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
    const approvalId = approvalIdOf(input, newest?.approvalId ?? null, normalizedProfiles);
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
    refuseStaleBoardReleases(view.questions, build);
    const boardDecisionInput = input.decision;
    const pendingDecision = boardDecisionInput === undefined ? undefined : verifyBoardDecision(view.questions, boardDecisionInput, build, same);
    const keys = build.heists.map((heist) => heist.key);
    const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
    const droppedStarted = droppedStartedOf(state, build);
    const takeOutIds = new Set(droppedStarted.filter((item) => !item.takeOut).map((item) => takeOutHeistId(item.key)));
    const refuseTitles = new Map([...titles, ...droppedStarted.map((item) => [takeOutHeistId(item.key), `Take out ${item.title}`] as const)]);
    const unknown = input.selected.filter((key) => !titles.has(key) && !takeOutIds.has(key));
    const unknownTakeOuts = unknown.filter((key) => takenOutKey(key) !== null);
    const unknownHeists = unknown.filter((key) => takenOutKey(key) === null);
    if (unknownHeists.length > 0) throw new PlanError('plan_invalid', BUILD_REFUSAL_WORDS.unknownHeists(latest, unknownHeists));
    if (unknownTakeOuts.length > 0) {
      const keys = unknownTakeOuts.map((key) => takenOutKey(key)!);
      const names = keys.map((key) => entriesOf(state, key).at(-1)?.title ?? state.handed.find((item) => item.key === key)?.title ?? key);
      throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.alreadyTakingOut(names), { heists: keys, revision: latest, changes: [] });
    }

    if (!game && input.profiles !== undefined && Object.keys(input.profiles).length > 0) {
      throw new PlanError('plan_invalid', 'profiles are only accepted for a build plan in a game-dev repository');
    }
    const profileOverrides: Record<string, BuildHeistProfileName> = {};
    if (game) {
      const previous = newest !== null && newest.revision === latest ? newest.profileOverrides ?? {} : {};
      const rawSource = ledger.planBuildSource(planId, latest, pendingDecision);
      const previousOverrides = Object.fromEntries(
        Object.entries(previous).filter(([key]) => {
          const heist = build.heists.find((entry) => entry.key === key);
          return heist !== undefined && previous[key] !== heist.profile;
        }),
      ) as Record<string, BuildHeistProfileName>;
      const baselineSource = applyHeistProfiles(rawSource, previousOverrides);
      const baselineIdentities = planVersionIdentities(baselineSource);
      for (const key of Object.keys(normalizedProfiles)) {
        if (!build.heists.some((heist) => heist.key === key)) {
          throw new PlanError('plan_invalid', `profiles names "${key}", which is not a heist of this build plan`);
        }
        if (handoverOf(state, baselineIdentities, key) !== 'new' && normalizedProfiles[key] !== previousOverrides[key]) {
          throw new PlanError('plan_invalid', `profiles.${key} can only be chosen before the heist is handed over; it is already handed over in this version`);
        }
      }
      const selected = new Set(input.selected);
      for (const heist of build.heists) {
        if (handoverOf(state, baselineIdentities, heist.key) !== 'new') {
          const kept = previousOverrides[heist.key];
          if (kept !== undefined) profileOverrides[heist.key] = kept;
          // Handed over again with no profile kept or in the Blueprint: the
          // one its newest hand-over ran on (#799), so a later version that
          // names none never switches it silently. With none, its entry
          // runs on engineer (`freezeDecision`).
          else if (heist.profile === undefined && selected.has(heist.key)) {
            const ranOn = profileRanOn(state.current.get(heist.key));
            if (ranOn !== null) profileOverrides[heist.key] = ranOn;
          }
          continue;
        }
        if (!selected.has(heist.key)) continue;
        const chosen = normalizedProfiles[heist.key];
        if (chosen !== undefined && chosen !== heist.profile) profileOverrides[heist.key] = chosen;
      }
      // Only a heist this approval hands over for the first time needs a
      // profile: work handed over before the repository turned game-dev
      // needs none, and when it is handed over again its entry runs on
      // engineer (#799, `freezeDecision`).
      const missing = build.heists.filter((heist) => selected.has(heist.key) && handoverOf(state, baselineIdentities, heist.key) === 'new' &&
        (profileOverrides[heist.key] ?? heist.profile) === undefined);
      if (missing.length > 0) {
        throw new BuildHandoffError(
          'build_refused',
          `A game-dev plan needs a task profile for each heist it hands over (${BUILD_HEIST_PROFILES.join(', ')}): ${missing.map((heist) => heist.title).join(', ')} ${missing.length === 1 ? 'has' : 'have'} none. Choose one on the plan's waves, or ask Margo to give ${missing.length === 1 ? 'it' : 'them'} one.`,
        );
      }
    }
    const source = applyHeistProfiles(ledger.planBuildSource(planId, latest, pendingDecision), profileOverrides);
    const identities = planVersionIdentities(source);
    const handover = (key: string): BuildHandover => handoverOf(state, identities, key);
    // The same approval sent again after some of its heists failed hands
    // those over again; the rest of it stands.
    const asked = new Set(same ? input.selected.filter((key) => takenOutKey(key) !== null || handover(key) !== 'handed-over') : input.selected);
    // What holds a heist back: an open question, or an answer given after
    // this version, that a step of the heists it holds rests on; or more of
    // the plan than a minion can read whole.
    let limits = approvalLimits(source, { workflow: options.intake.workflow(), repoPath: repo?.path ?? null }, { ...limitContext(planId, state, build), gameDev: game });
    // A ticked heist the pipeline is starting right now may go back to
    // waiting: look again in a moment, before the rules call it started.
    startingNow(state, asked, titles, latest);
    // The rules decide what the approval does, or refuse it by name: a
    // heist handed over as it reads now, or started; one that would wait on
    // what never comes; what a heist waits for left out; nothing to do.
    const previewQuestions = boardDecisionInput === undefined ? view.questions : withPendingBoardDecision(view.questions, boardDecisionInput);
    const plannedView = viewFactsOf(planId, state, build, identities, buildHolds(doc, cardsOf(previewQuestions)), limits);
    const board = boardDecisionInput === undefined ? null : pressedBoard(boardDecisionInput, previewQuestions);
    // What a board's press ticks by itself, whatever its page sent: the
    // owner's own ticks are kept as sent.
    const press = board === null ? null : boardPress(doc, build, plannedView, board);
    const ticked = new Set([...asked, ...(press?.ticks ?? [])]);
    const holds = press?.holds ?? plannedView.holds;
    const planned = effectOf(state, press?.facts ?? buildFactsOf(build, plannedView, true), identities, ticked, input.blueprintFile, press !== null);
    const going = new Set([...planned.ticked, ...planned.moved, ...planned.takeOuts.map(takeOutHeistId)]);
    refuseHeld(holds, previewQuestions, limits, going, refuseTitles, planned.copy);
    if (press !== null) requireReleasedTicks(press, board!.releases, asked, refuseTitles);
    refuseDashed(doc, going, refuseTitles);
    // In a repository GC creates, the copy of the Blueprint waits on the set-up too.
    const setUp = setUpHeistKey(source);
    if (planned.copy && setUp !== null && !going.has(setUp) && handover(setUp) !== 'handed-over') {
      const name = titles.get(setUp)!;
      throw new BuildHandoffError('build_selection', `The copy of the Blueprint waits on ${name}: tick ${name} too, or leave the copy out for now.`, { heists: [setUp] });
    }
    const failedAgain = planned.ticked.filter((key) => handover(key) === 'failed').map((key) => titles.get(key)!);
    // Heists GC hands over again, and the copy: one the pipeline is starting
    // right now is named, and the rest can go without it.
    const handsOver = [...planned.ticked, ...planned.moved, ...planned.takeOuts.map(takeOutHeistId), ...(planned.copy ? [BLUEPRINT_FILE_HEIST] : [])];
    startingNow(state, handsOver, titles, latest);
    const accepted = acceptedOf(state, planned.replace);
    // A game plan's new repository that config does not list: GC counts it
    // a game repository through the plan, and proposes the config line (it
    // never edits config.toml itself).
    let gameRepoProposal: string | null = null;
    if (repo === null) {
      repo = await createRepository(planId, plan.name, approvalId, wanted!);
      if (game && options.gameDev?.listedInConfig?.(repo.name) !== true) gameRepoProposal = gameRepoProposalWords(repo.name);
      limits = approvalLimits(source, { workflow: options.intake.workflow(), repoPath: repo.path }, { ...limitContext(planId, state, build), gameDev: game });
      refuseHeld(holds, previewQuestions, limits, going, refuseTitles, planned.copy);
    }

    // The raising heist is amended in place instead of getting a follow-up
    // (#693 phase 6): its change goes to the held job as an amendment, and a
    // directive resumes it. A follow-up would wait on its own blocked base.
    const amended = new Map<string, { readonly base: Handed; readonly reportKey: string; readonly identity: string; readonly body: string }>();
    const raisers = ledger.planConflictRaisers(planId);
    const raising = new Set(raisers.map((raiser) => raiser.heistKey));
    for (const key of planned.ticked) {
      if (key === BLUEPRINT_FILE_HEIST || takenOutKey(key) !== null) continue;
      const base = amendBaseOf(state, key, handover(key), raising);
      if (base === undefined) continue;
      const raiser = raisers.find((candidate) => candidate.heistKey === key)!;
      const reportKey = raiser.conflictKey;
      const card = view.questions.find((question) => question.key === reportKey);
      if (card === undefined || card.status !== 'answered' || card.answer === null || conflictLeftAsIs(card.card, card.answer)) continue;
      const identity = identities.get(key);
      if (identity === undefined) continue;
      const before = briefingOf(planId, base);
      if (before === null) throw new BuildHandoffError('build_refused', BUILD_REFUSAL_WORDS.entryMissing(base.entryId), {}, 500);
      const capture = planBuildCapture(source);
      const intakePlan = planBuildIntakePlan(source, capture);
      const intakeHeist = intakePlan.heists.find((candidate) => candidate.id === key);
      if (intakeHeist === undefined) throw new Error(`the build plan has no heist "${key}"`);
      const after = renderPlanHeistBriefing({
        proposal: { snapshots: capture.snapshots, workflow: options.intake.workflow() }, heist: intakeHeist, sourcePolicy: INTAKE_SOURCE_POLICY,
        approval: { intakeId: planIntakeId(planId, approvalId), requestId: approvalId, revisionId: '0'.repeat(64), selected: [key] },
      });
      amended.set(key, { base, reportKey, identity, body: planChangeLines(planChanges(before, after)) });
    }
    const queueSelection = planned.selection.filter((selected) => !amended.has(takenOutKey(selected) ?? selected));
    const acceptedForIntake = new Map<string, { readonly entryId: string; readonly identity: string }>(accepted);
    for (const [key, item] of amended) acceptedForIntake.set(key, { entryId: item.base.entryId, identity: item.identity });


    // Read, render and measure first: intake's preview, its records of the
    // approval with every briefing, and what the plan keeps of each. The
    // folder stays guarded while the press runs; a refusal marks it so the
    // disk lifecycle reclaims it later (#727).
    let records: PlanApprovalRecords | null = null;
    let added: readonly PlanHandOver[] = [];
    let previewFolder: string | null = null;
    let releasePreview: (() => void) | null = null;
    let pendingPreview: Promise<unknown> | null = null;
    const markPreviewRefusedQuietly = (folder: string): void => {
      try {
        const marked = options.intake.markPreviewRefused(folder);
        if (!marked) log('warn', 'preview refusal marker not written: no preview request namespace exists', { plan_id: planId, approval_id: approvalId });
      } catch (error) {
        log('error', 'preview refusal marker could not be written; the original refusal stands', {
          plan_id: planId, approval_id: approvalId, error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    try {
    if (queueSelection.length > 0) {
      await breathe();
      const intakeId = planIntakeId(planId, approvalId);
      const capture = planBuildCapture(source);
      previewFolder = options.intake.previewRequestFolder(repo.path, intakeId, approvalId);
      releasePreview = options.intake.holdPreview(previewFolder);
      let proposal: Awaited<ReturnType<IntakeService['previewPlan']>>;
      const work = options.intake.previewPlan(
        { repoPath: repo.path, intakeId, requestId: approvalId, source: { kind: 'plan', planId, revision: latest }, plan: planBuildIntakePlan(source, capture, limitContext(planId, state, build).takeOuts) },
        // The very capture the view and the limits read: it carries what the
        // plan's stored version does not, a board decision this approval
        // records (#745) and the task profiles the owner chose (#815).
        capture,
      );
      pendingPreview = work;
      try {
        proposal = await within(work, plan.name);
        pendingPreview = null;
      } catch (error) {
        if (error instanceof IntakeError && (error.code === 'intake_output_bounds' || error.code === 'intake_aggregate_bounds')) {
          throw new BuildHandoffError('build_too_large', BUILD_REFUSAL_WORDS.planTooLarge(plan.name));
        }
        throw refused(error);
      }
      await breathe();
      const builtOn = new Map<string, string>();
      for (const selected of queueSelection) {
        const subject = takenOutKey(selected);
        if (subject !== null) {
          const base = baseOf(state, subject);
          if (base !== undefined) builtOn.set(selected, base.entryId);
        } else {
          const base = baseOf(state, selected);
          if (base !== undefined) builtOn.set(selected, base.entryId);
        }
      }
      try {
        records = options.approval.preparePlan({ repoPath: repo.path, intakeId, requestId: approvalId, revisionId: proposal.revisionId, expectedToken: null, selected: queueSelection }, acceptedForIntake, builtOn, game);
      } catch (error) {
        if (error instanceof IntakeError && error.code === 'intake_output_bounds') {
          throw new BuildHandoffError('build_too_large', APPROVAL_TOO_LARGE);
        }
        throw refused(error);
      }
      const { approved } = records;
      added = approved.selected.map((selected, index) => {
        const entry = approved.entries[index]!;
        const subject = takenOutKey(selected);
        const key = subject ?? selected;
        const title = subject === null ? entry.title : droppedStarted.find((item) => item.key === subject)?.title ?? state.handed.find((item) => item.key === subject)?.title ?? entry.title;
        return { key, title, entryId: entry.id, identity: planEntryIdentity(entry.briefing), prerequisites: entry.prerequisites.map((prerequisite) => prerequisite.id), ...(subject === null ? {} : { takeOut: true }), approvalId };
      });
    }
    await breathe();
    const prepared = records;
    const inPlan = new Set(keys);
    const fingerprint = (effect: Effect, given: Accepted): string => canonical({
      ticked: effect.ticked, moved: effect.moved, selection: effect.selection, copy: effect.copy, amends: effect.amends,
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
        refuseStaleBoardReleases(fresh.questions, build);
        // A board choice lands in the same transaction as the hand-over: the
        // answer is recorded first (re-checking its wording on a fresh read)
        // and everything after reads the answered plan; a refusal rolls all
        // of it back (#745).
        if (boardDecisionInput !== undefined) {
          verifyBoardDecision(fresh.questions, boardDecisionInput, build, same);
          ledger.answerPlanQuestion(planId, boardDecisionInput.key, {
            answer: { kind: 'option', optionId: boardDecisionInput.optionId },
            note: boardDecisionInput.note,
            cardRevision: boardDecisionInput.cardRevision,
          }, 'owner', undefined, { wake: false });
        }
        const afterAnswer = boardDecisionInput === undefined ? fresh : stillAsRead(planId, latest);
        const currentQuestions = afterAnswer.questions;
        refuseStaleBoardReleases(currentQuestions, build);
        const now = stateOf(planId);
        if ((now.newest?.approvalId ?? null) !== (newest?.approvalId ?? null)) throw overtaken(plan.name);
        startingNow(now, [...handsOver, ...planned.replace.map((item) => item.key)], titles, latest);
        let currentIdentities = identities;
        if (boardDecisionInput !== undefined) {
          const currentSource = applyHeistProfiles(ledger.planBuildSource(planId, latest), profileOverrides);
          currentIdentities = planVersionIdentities(currentSource);
        }
        const currentView = viewFactsOf(planId, now, build, currentIdentities, buildHolds(doc, cardsOf(currentQuestions)), limits);
        const currentPress = board === null ? null : boardPress(doc, build, currentView, board);
        refuseHeld(currentPress?.holds ?? currentView.holds, currentQuestions, limits, going, titles, planned.copy);
        if (currentPress !== null) requireReleasedTicks(currentPress, board!.releases, asked, refuseTitles);
        let effect: Effect;
        try {
          effect = effectOf(now, currentPress?.facts ?? buildFactsOf(build, currentView, true), currentIdentities, ticked, input.blueprintFile, currentPress !== null);
        } catch (error) {
          // The rules took these ticks before the preview: what refuses them
          // now moved in the queue meanwhile, as the owner did not read it.
          if (!(error instanceof BuildHandoffError && error.code === 'build_selection')) throw error;
          const heists = (error.details['heists'] as readonly string[] | undefined) ?? [];
          throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.queueMoved(heists.map((key) => titles.get(key) ?? key)), { heists, revision: latest, changes: [] });
        }
        const goingNow = new Set([...effect.ticked, ...effect.moved]);
        if (effect.copy && setUp !== null && !goingNow.has(setUp) && handoverOf(now, currentIdentities, setUp) !== 'handed-over') {
          const name = titles.get(setUp)!;
          throw new BuildHandoffError('build_selection', `The copy of the Blueprint waits on ${name}: tick ${name} too, or leave the copy out for now.`, { heists: [setUp] });
        }
        if (fingerprint(effect, acceptedOf(now, effect.replace)) !== fingerprint(planned, accepted)) {
          const moved = new Set([...planned.replace, ...effect.replace].filter((item) => !planned.replace.some((other) => other.entryId === item.entryId) || !effect.replace.some((other) => other.entryId === item.entryId)).map((item) => item.key));
          for (const key of [...planned.amends, ...effect.amends]) if (planned.amends.includes(key) !== effect.amends.includes(key)) moved.add(key);
          throw new BuildHandoffError('build_stale', BUILD_REFUSAL_WORDS.queueMoved([...moved].map((key) => titles.get(key) ?? key)), { heists: [...moved], revision: latest, changes: [] });
        }
        if (prepared !== null) options.approval.commitPlan(prepared);
        // A heist another open board still decides, or that someone holds,
        // waits on in its new entry (#819): placed before this commits, so
        // no pipeline pass ever sees that entry free.
        if (boardDecisionInput !== undefined) {
          ledger.holdPlanHandOvers(added.filter((item) => item.takeOut !== true && item.key !== BLUEPRINT_FILE_HEIST).map((item) => ({ entryId: item.entryId, replaces: now.current.get(item.key)?.entryId ?? null })));
        }
        const cancelled = cancel(plan.name, planned.replace, keys);
        const startedDropped = new Set(droppedStartedOf(now, build).map((item) => item.key));
        const answeredCard = boardDecisionInput === undefined ? undefined : currentQuestions.find((question) => question.key === boardDecisionInput.key);
        const recordedDecision = boardDecisionInput === undefined || answeredCard === undefined
          ? undefined
          : { key: boardDecisionInput.key, optionId: boardDecisionInput.optionId, note: boardDecisionInput.note, says: describePlanAnswer(answeredCard.card, { kind: 'option', optionId: boardDecisionInput.optionId }) };
        const approval = ledger.recordPlanBuildApproval({
          approvalId, planId, revision: latest, sha256: input.sha256, selected: [...planned.ticked, ...planned.takeOuts.map(takeOutHeistId)], moved: planned.moved,
          cancelled: [...new Set(cancelled.map((item) => item.key))], blueprintFile: planned.copy, repo: repo.name, after: newest?.approvalId ?? null,
          ...(Object.keys(profileOverrides).length === 0 ? {} : { profileOverrides }),
          ...(recordedDecision === undefined ? {} : { boardDecision: recordedDecision }),
          handOvers: keptAfter(now, new Set(cancelled.map((item) => item.entryId)), added, inPlan),
        });
        for (const [key, item] of amended) {
          const contract = ledger.effectiveContract(item.base.entryId);
          if (contract === null) throw new BuildHandoffError('build_refused', `job "${item.base.entryId}" has no contract to amend`, {}, 409);
          const result = ledger.addJobAmendment({
            jobId: item.base.entryId, body: item.body, approval: { by: 'owner', reference: approvalId },
            expectedContractSha256: contract.contractSha256, idempotencyKey: `plan-conflict:${approvalId}:${item.base.entryId}`, effect: 'material',
          });
          if (result.status !== 'accepted') throw new BuildHandoffError('build_refused', `GC could not amend ${titles.get(key) ?? item.base.title}: ${result.reason}`, { intake: result.code }, 409);
          ledger.recordPlanBuildAmended({
            planId, key, conflictKey: item.reportKey, title: titles.get(key) ?? item.base.title, entryId: item.base.entryId, revision: latest, identity: item.identity, approvalId,
          });
        }
        const handedEntries = [...added, ...[...amended].map(([key, item]) => ({ key, title: titles.get(key) ?? item.base.title, entryId: item.base.entryId }))];
        const handed = handedOver(handedEntries, titles);
        const handedWords = wordsOf(plan.name, handed, cancelled.map((item) => ({ key: item.key, title: titles.get(item.key) ?? item.title, ...(startedDropped.has(item.key) ? { change: true } : {}) })), failedAgain);
        const words = gameRepoProposal === null ? handedWords : `${handedWords} ${gameRepoProposal}`;
        ledger.recordPlanNotice(planId, words);
        options.notify({ id: `plan-build-approved-${planId}-${approvalId}`, kind: 'plan-build-approved', title: words });
        return { approval, handedOver: handed, cancelled, again: false, words };
      });
    } catch (error) {
      throw interrupted(error, plan.name);
    }
    } catch (error) {
      if (previewFolder !== null) markPreviewRefusedQuietly(previewFolder);
      throw interrupted(error, plan.name);
    } finally {
      const release = releasePreview;
      const pending = pendingPreview;
      const folder = previewFolder;
      if (release !== null) {
        if (pending === null) release();
        else {
          // A timed-out preview may still write after the timeout: keep the
          // in-memory guard until it settles, then mark the final folder
          // refused before the disk lifecycle may reclaim it (#727).
          void pending.then(() => undefined, () => undefined).finally(() => {
            if (folder !== null) markPreviewRefusedQuietly(folder);
            release();
          });
        }
      }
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
    if (record === undefined || index < 0) return null;
    const selected = record.selected[index];
    if (selected !== key && (selected === undefined || takenOutKey(selected) !== key)) return null;
    return { entry: record.entries[index]!, row };
  }

  return { view, agree, limits, approve, repository, handedOverEntry };
}

/** A write of an approval's transaction that failed: all of it rolled
 * back, so the same approval goes through when it is sent again. */
function interrupted(error: unknown, planName: string): unknown {
  if (error instanceof BuildHandoffError || (error instanceof PlanError && error.code === 'plan_archived')) return error;
  if (error instanceof PlanError && error.code === 'build_approved_since') return overtaken(planName);
  // A board decision refused inside the approval's transaction (its card
  // reworded, withdrawn, answered, or its releases gone): the answer and
  // every hand-over roll back, and the refusal goes back in its own words.
  if (error instanceof PlanError && ['question_changed', 'question_withdrawn', 'question_answered', 'question_not_found', 'plan_invalid', 'plan_board_releases'].includes(error.code)) return error;
  // The pipeline refused a heist's task profile (#799): approving again
  // meets the same refusal, so it is a refusal in its own words, never
  // "interrupted".
  if (error instanceof TaskProfileError) {
    return new BuildHandoffError('build_refused', `GC cannot hand the heists of ${planName} over: ${error.message}`, { profile: error.profile }, undefined, error);
  }
  return new BuildHandoffError('build_interrupted', BUILD_REFUSAL_WORDS.interrupted(), {}, undefined, error);
}

/** An intake refusal: its words and status under one code. Anything else
 * is GC's own failure. */
function refused(error: unknown): unknown {
  if (error instanceof IntakeError) return new BuildHandoffError('build_refused', error.message, { intake: error.code }, error.status);
  return error;
}
