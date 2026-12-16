import { acceptedHeists, IntakePartialFailure, type IntakeApprovalService } from '../intake/approval.js';
import type { IntakeService } from '../intake/service.js';
import { canonical, digest, IntakeError, type Heist, type IntakeReadback } from '../intake/types.js';
import type { PipelineService } from '../dispatch/pipeline.js';
import type { LedgerApi } from '../ledger/api.js';
import { PlanError, type PlanBuildApproval, type PlanViewQuestion } from '../ledger/plans.js';
import type { BlueprintDocument, BuildHeist } from './blueprint-doc.js';
import { buildHolds, joinNames, type BuildHold } from './build-plan.js';
import { BLUEPRINT_FILE_HEIST, BLUEPRINT_FILE_TITLE, planBuildCapture, planBuildIntakePlan } from './build-slice.js';

/**
 * The owner approves a plan's build (#693 phase 3, docs/PLAN-ROOM.md, "From
 * the plan to the build"): `POST /api/plans/:id/build/approve`.
 *
 * The approval binds to what the owner read: the Blueprint version and the
 * sha256 of its build plan. GC checks, in this order, and refuses in plain
 * words: Margo is not mid-turn (she holds the same token, and an approval is
 * the owner's alone); the plan is open and has a repository; the version is
 * still the newest (a newer one is refused with what changed); it is agreed
 * and has a build plan; the sha256 is its build plan's; the heists ticked
 * are known, not already handed over, come with the heists they wait on, and
 * no open question holds them (`buildHolds`). Then intake previews the
 * version as a `plan` source, reviews it and approves the heists ticked,
 * with GC's heist that puts the Blueprint in the repository; the pipeline
 * queues them, each waiting for the heists it needs to be merged. The
 * approval is recorded (`plan.build-approved`) once intake holds it.
 *
 * The same approval sent again (same version, sha256 and ticks) finishes
 * what an interrupted one left and hands nothing over twice.
 */

export const BUILD_ERROR_STATUS = {
  planner_working: 409,
  build_no_repository: 409,
  build_not_ready: 409,
  build_stale: 409,
  build_changed: 409,
  build_selection: 409,
  build_held: 409,
  build_too_large: 413,
  build_interrupted: 503,
  build_refused: 409,
} as const;
export type BuildErrorCode = keyof typeof BUILD_ERROR_STATUS;

/** A refused approval: `code` for callers, the message for the owner, and
 * what it is about (`holds`, `changes`) for the page. */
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
    | 'getPlanView' | 'getPlanBlueprint' | 'planBuildSource' | 'recordPlanBuildApproval' | 'listPlanBuildApprovals'
    | 'getApprovedIntakeReview' | 'listApprovedIntakeReviews' | 'getIntakeReview' | 'getJob'>;
  readonly intake: Pick<IntakeService, 'previewPlan' | 'read'>;
  readonly approval: Pick<IntakeApprovalService, 'review' | 'approve'>;
  readonly pipeline: Pick<PipelineService, 'entry'>;
  /** The path of a managed repository, by its name; null when the name is
   * not one now. */
  readonly repoPath: (name: string) => string | null;
  /** The plan whose planner turn is running, or null. */
  readonly busy: () => string | null;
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
  readonly approvals: readonly PlanBuildApproval[];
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
}

export interface BuildHandoff {
  view(planId: string): BuildView;
  approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved>;
}

/** sha256 of a build plan as GC stores it: what an approval binds to. */
export function buildPlanSha256(build: NonNullable<BlueprintDocument['build']>): string {
  return digest(JSON.stringify(build));
}

interface ApproveBody {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
}

function parseBody(body: Readonly<Record<string, unknown>>): ApproveBody {
  const unknown = Object.keys(body).find((key) => !['revision', 'sha256', 'selected'].includes(key));
  if (unknown !== undefined) throw new PlanError('plan_invalid', `the body has an unknown field "${unknown}" (allowed: revision, sha256, selected)`);
  const { revision, sha256, selected } = body;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new PlanError('plan_invalid', 'revision is the Blueprint version you read, a whole number from 1');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw new PlanError('plan_invalid', 'sha256 is the build plan\'s sha256 as the build view gives it: 64 lowercase hex digits');
  if (!Array.isArray(selected) || selected.length === 0 || selected.some((key) => typeof key !== 'string') || new Set(selected).size !== selected.length) {
    throw new PlanError('plan_invalid', 'selected lists the heists you ticked, by key: at least one, each once');
  }
  return { revision, sha256, selected: selected as string[] };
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

/** The holds that touch the heists ticked, as the owner reads them. */
function heldWords(holds: readonly BuildHold[], ticked: ReadonlySet<string>, questions: readonly PlanViewQuestion[], titles: ReadonlyMap<string, string>): { readonly sentence: string; readonly held: readonly string[] } {
  const clauses: string[] = [];
  const held = new Set<string>();
  for (const hold of holds) {
    const keys = hold.heists.filter((key) => ticked.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => held.add(key));
    const question = questions.find((card) => card.key === hold.key)?.card.question ?? hold.key;
    const names = joinNames(keys.map((key) => titles.get(key) ?? key));
    const cannot = `${names} can't start`;
    clauses.push(hold.reason === 'waiting'
      ? `“${question}” waits for your answer, so ${cannot} until you answer it`
      : hold.reason === 'answered'
        ? `You answered “${question}” after this version was written, so ${cannot} until Margo writes the Blueprint again with your answer`
        : `You changed your answer to “${question}” since this version, so ${cannot} until Margo writes the Blueprint again with your new answer`);
  }
  const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
  const rest = held.size < ticked.size ? ` Untick ${joinNames([...held].map((key) => titles.get(key) ?? key))} to approve the rest now.` : '';
  return { sentence: `${clauses.map((clause) => `${capital(clause)}.`).join(' ')}${rest}`, held: [...held] };
}

export function createBuildHandoff(options: BuildHandoffOptions): BuildHandoff {
  const { ledger } = options;

  function view(planId: string): BuildView {
    const view = ledger.getPlanView(planId);
    const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
    return {
      planId,
      revision: view.blueprint?.revision ?? 0,
      shape: doc?.shape ?? null,
      sha256: doc?.build === null || doc === null ? null : buildPlanSha256(doc.build),
      repo: view.plan.repo,
      holds: doc === null ? [] : buildHolds(doc, cardsOf(view.questions)),
      approvals: ledger.listPlanBuildApprovals(planId),
    };
  }

  /** The heists intake holds for this approval, with the pipeline's state. */
  function handedOver(readback: IntakeReadback, titles: ReadonlyMap<string, string>): readonly HandedOver[] {
    const title = (key: string): string => (key === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_TITLE : titles.get(key) ?? key);
    return [
      ...readback.accepted.map(({ heistId, entryId, state }) => ({ key: heistId, title: title(heistId), entryId, state })),
      ...readback.remaining.map(({ heistId, entryId }) => ({ key: heistId, title: title(heistId), entryId, state: null })),
    ];
  }

  async function approve(planId: string, body: Readonly<Record<string, unknown>>): Promise<BuildApproved> {
    const input = parseBody(body);
    const busy = options.busy();
    if (busy !== null) {
      let name = 'a plan';
      try { name = ledger.getPlanView(busy).plan.name; } catch { /* the busy plan's name is a courtesy */ }
      throw new BuildHandoffError('planner_working', `Margo is working on ${name} right now. Approve once she has finished, so the plan you approve is the one you read.`);
    }
    const view = ledger.getPlanView(planId);
    const { plan } = view;
    if (plan.status === 'archived') throw new PlanError('plan_archived', `plan "${plan.name}" is archived and takes no more changes`);
    if (plan.repo === null) throw new BuildHandoffError('build_no_repository', `${plan.name} has no repository yet, so its build can't start.`);
    const repoPath = options.repoPath(plan.repo);
    if (repoPath === null) throw new BuildHandoffError('build_no_repository', `${plan.name}'s repository, ${plan.repo}, is not one GC manages now, so its build can't start.`);
    const repo = plan.repo;
    const intakeId = planId;
    // Made from what the owner read and ticked, so the same approval sent
    // again is the same intake request.
    const approvalId = `v${input.revision}-${digest(canonical({ sha256: input.sha256, selected: [...input.selected].sort() })).slice(0, 16)}`;
    const record = (selected: readonly string[], blueprintFile: boolean): PlanBuildApproval => ledger.recordPlanBuildApproval({
      approvalId, planId, revision: input.revision, sha256: input.sha256, selected, blueprintFile, repo,
    });

    // The same approval again: intake already holds it, so finish handing it
    // over (an interrupted enqueue) and record it if that was not done, even
    // when Margo has written a newer version since.
    let previous: Awaited<ReturnType<IntakeService['previewPlan']>> | null = null;
    try { previous = options.intake.read(repoPath, intakeId, approvalId); } catch (error) {
      if (!(error instanceof IntakeError && error.code === 'intake_not_found')) throw error;
    }
    const recorded = previous === null ? null : ledger.getApprovedIntakeReview(repoPath, intakeId, previous.revisionId);
    if (previous !== null && recorded !== null && recorded.requestId === approvalId) {
      const keys = recorded.selected.filter((key) => key !== BLUEPRINT_FILE_HEIST);
      const shown = ledger.getPlanBlueprint(planId, input.revision);
      const known = new Map((shown.format === 2 ? shown.document.build?.heists ?? [] : []).map((heist) => [heist.key, heist.title]));
      const ordered = [...known.keys()].filter((key) => keys.includes(key));
      const file = recorded.selected.includes(BLUEPRINT_FILE_HEIST);
      const readback = handOver(() => options.approval.approve({
        repoPath, intakeId, requestId: approvalId, revisionId: previous.revisionId, expectedToken: recorded.previousToken, selected: recorded.selected,
      }, 'plan'), () => record(ordered, file));
      return { approval: record(ordered, file), handedOver: handedOver(readback, known) };
    }

    if (view.blueprint === null) throw new BuildHandoffError('build_not_ready', `${plan.name} has no Blueprint yet, so there is no build plan to approve.`);
    const latest = view.blueprint.revision;
    if (input.revision > latest) throw new PlanError('plan_invalid', `${plan.name} has no version ${input.revision}: its newest is version ${latest}`);
    if (input.revision < latest) {
      const read = ledger.getPlanBlueprint(planId, input.revision);
      const newest = view.blueprint;
      const changed = read.format === 2 && newest.format === 2 ? changesBetween(read.document, newest.document) : { words: 'the Blueprint changed', changes: [] };
      throw new BuildHandoffError('build_stale',
        `Margo wrote version ${latest} after version ${input.revision}, the one you read: ${changed.words}. Read version ${latest}, then approve it.`,
        { revision: latest, changes: changed.changes });
    }
    const doc = view.blueprint.format === 2 ? view.blueprint.document : null;
    if (doc === null || doc.build === null) throw new BuildHandoffError('build_not_ready', `Version ${latest} of ${plan.name} has no build plan yet: Margo writes one once you agree the Blueprint.`);
    if (doc.shape !== 'agreed') throw new BuildHandoffError('build_not_ready', `Version ${latest} of ${plan.name} is still a draft: agree the Blueprint with Margo first, then approve its build plan.`);
    if (buildPlanSha256(doc.build) !== input.sha256) throw new BuildHandoffError('build_changed', `This is not the build plan of version ${latest} as GC keeps it: read it again, then approve what you see.`);
    const heists = doc.build.heists;
    const titles = new Map(heists.map((heist) => [heist.key, heist.title]));
    const unknown = input.selected.filter((key) => !titles.has(key));
    if (unknown.length > 0) throw new PlanError('plan_invalid', `version ${latest}'s build plan has no heist ${unknown.map((key) => `"${key}"`).join(', ')}`);
    const selected = heists.map((heist) => heist.key).filter((key) => input.selected.includes(key));

    // What holds a ticked heist back: an open question, or an answer given
    // after this version, that a step of the heists it holds rests on.
    const holds = buildHolds(doc, cardsOf(view.questions));
    const ticked = new Set(selected);
    const blocked = heldWords(holds, ticked, view.questions, titles);
    if (blocked.held.length > 0) {
      throw new BuildHandoffError('build_held', blocked.sentence, {
        holds: holds.filter((hold) => hold.heists.some((key) => ticked.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => ticked.has(key)) })),
      });
    }

    const source = ledger.planBuildSource(planId, latest);
    const capture = planBuildCapture(source);
    const intakePlan = planBuildIntakePlan(source, capture);
    const intakeHeist = new Map(intakePlan.heists.map((heist) => [heist.id, heist]));
    // Heists an earlier approval handed over, by the content they were
    // handed over with: only the same content counts as handed over.
    const accepted = acceptedHeists(ledger, options.pipeline, { repoPath, intakeId, revisionId: '' });
    const already = (id: string): boolean => accepted.get(id)?.heist === canonical(intakeHeist.get(id) as Heist);
    const again = selected.filter(already);
    if (again.length > 0) {
      throw new BuildHandoffError('build_selection', `${joinNames(again.map((key) => titles.get(key)!))} ${again.length === 1 ? 'is' : 'are'} already handed over as they read in this version: untick ${again.length === 1 ? 'it' : 'them'}.`);
    }
    for (const heist of heists.filter((candidate) => ticked.has(candidate.key))) {
      const missing = heist.after.filter((key) => !ticked.has(key) && !already(key));
      if (missing.length > 0) {
        const names = joinNames(missing.map((key) => titles.get(key)!));
        throw new BuildHandoffError('build_selection', `${heist.title} waits on ${names}: tick ${names} too, or approve ${missing.length === 1 ? 'it' : 'them'} first.`);
      }
    }
    const blueprintFile = !already(BLUEPRINT_FILE_HEIST);

    let proposal: Awaited<ReturnType<IntakeService['previewPlan']>>;
    try {
      proposal = await options.intake.previewPlan({ repoPath, intakeId, requestId: approvalId, source: { kind: 'plan', planId, revision: latest }, plan: intakePlan });
    } catch (error) {
      if (error instanceof IntakeError && (error.code === 'intake_output_bounds' || error.code === 'intake_aggregate_bounds')) {
        throw new BuildHandoffError('build_too_large', `${plan.name}'s plan is too large to hand to the minions in one piece: ask Margo to shorten the Blueprint.`);
      }
      throw refused(error);
    }
    const head = ledger.getIntakeReview(repoPath, intakeId);
    const decision = { repoPath, intakeId, requestId: approvalId, revisionId: proposal.revisionId };
    let reviewed: IntakeReadback;
    try { reviewed = options.approval.review({ ...decision, expectedToken: head?.token ?? null }, 'plan'); } catch (error) { throw refused(error); }
    const readback = handOver(() => options.approval.approve({
      ...decision, expectedToken: reviewed.review!.token, selected: [...selected, ...(blueprintFile ? [BLUEPRINT_FILE_HEIST] : [])],
    }, 'plan'), () => record(selected, blueprintFile));
    return { approval: record(selected, blueprintFile), handedOver: handedOver(readback, titles) };
  }

  /** Intake's approval, with its refusals in the owner's words. An
   * interrupted enqueue still records the approval intake now holds. */
  function handOver(run: () => IntakeReadback, recordIt: () => PlanBuildApproval): IntakeReadback {
    try {
      return run();
    } catch (error) {
      if (error instanceof IntakePartialFailure) {
        recordIt();
        throw new BuildHandoffError('build_interrupted', 'GC was interrupted while handing the heists to the minions: approve again with the same ticks to finish. Nothing is handed over twice.');
      }
      if (error instanceof IntakeError && error.code === 'intake_output_bounds') {
        throw new BuildHandoffError('build_too_large', 'These heists hand over more of the plan at once than GC takes in one approval: tick fewer heists, approve them, then approve the rest.');
      }
      throw refused(error);
    }
  }

  return { view, approve };
}

/** An intake refusal with no owner wording of its own: its words, its
 * status, under one code. Anything else is GC's own failure. */
function refused(error: unknown): unknown {
  if (error instanceof IntakeError) {
    return new BuildHandoffError('build_refused', error.message, { intake: error.code }, error.status);
  }
  return error;
}
