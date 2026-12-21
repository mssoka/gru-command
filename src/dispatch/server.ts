import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import { bearerOf, isJobTokenShaped, JOB_TOKEN_ROUTE_REFUSED, type JobTokenAuthority } from '../job-token.js';
import type { GruCommandConfig } from '../config.js';
import type { LogLevel } from '../logger.js';
import type { ChildWorkerRecord, EventRecord, JobDeliverable, LedgerApi } from '../ledger/api.js';
import { JOB_DISPLAY_NAME_MAX_LENGTH, AmbiguousDirectiveError, CreationContinuationConflictError, DirectiveConflictError, JobExistsError, LaneWriterConflictError, PhaseHandoffConflictError, PipelineConflictError, RecordNotFound, ReviewRequestConflictError, requireSafeRecordId } from '../ledger/api.js';
import { reviewRequestPayloadSha256, type ReviewRequestReadback } from './review-request.js';
import { parseReviewWaitRequest, REVIEW_WAIT_CORRECTION, ReviewWaitRequestError, type ReviewWaits } from './review-wait.js';
import { DIRECTIVE_RETIREMENT_CONTEXT, DirectiveRetirementError, directiveAdmissionClass, directiveStateName, readGitLabConflictBinding, type DirectiveRequestRecord, type DirectiveRetirementIntent, type LiveDirectiveState } from '../ledger/directives.js';
import { isJobTerminal, isObligationState } from '../ledger/states.js';
import { isReportDispositionOutcome, parseCompletionHandoffIntent, type CompletionHandoffIntent } from '../ledger/obligations.js';
import { parsePipelinePrerequisites, type PipelinePrerequisite } from '../ledger/pipeline.js';
import type { PipelineService } from './pipeline.js';
import type { IntakeService } from '../intake/service.js';
import { IntakeError } from '../intake/types.js';
import { IntakePartialFailure, type IntakeApprovalService } from '../intake/approval.js';
import type { IntakeSlicingService } from '../intake/slicing.js';
import type { NotificationCenter } from '../notifications/center.js';
import type { CreationContinuationRequestResult, DispatchService } from './service.js';
import { parsePreBootstrapPatchReference, PreBootstrapPatchError, type PreBootstrapPatchReference } from '../worktrees/prebootstrap-patch.js';
import { pendingPublicationAttempt } from './publication-evidence.js';
import { ReviewInProgressError, ReviewSupersessionUnconfirmedError, type WaveRunner } from './perkins.js';
import { CorrectionRefusedError, isAmendmentEffect, type AmendmentEffect, type DispatchCorrection } from '../review-inputs/amendments.js';
import { redactCreationTokens } from '../worktrees/creation-intent.js';
import { ProviderPolicyStoppedError, type DirectiveRegistry } from './fix-directive.js';
import { closeoutIntentView, type CanceledRequestCloseout } from './canceled-request-closeout.js';
import { abandonLiveDirectiveFromRoute, abandonPendingRebriefFromRoute, isOwnerDecision, OWNER_CONFIRMATION_REQUIRED,
  OwnerDecisionRequiredError, recoveryOwnerActionFromRoute, recoverInterruptedDirectiveFromRoute, recoverInterruptedRebriefFromRoute,
  resolveRetirementLane, retireInterruptedDirectiveFromRoute } from './directive-recovery.js';
import { executeAcceptedDirective, jobFenceInventory, type DirectiveProgressDeps } from './directive-progress.js';
import { surfaceRecoveryOwnerTransfer } from './recovery-owner.js';
import { resolveGitCommit } from './perkins-review/artifacts.js';
import type { RecoveryOwnerActionInput } from '../ledger/recovery-owner.js';
import { DirectiveCheckpointError } from '../runtime/directive-checkpoint.js';
import type { LessonsReferencePort } from '../lessons/types.js';
import { BranchBusyError } from './branch-idle.js';
import { deliveredTargetSha, type SilasOpsDigest } from './silas-driver.js';
import { gitLabConflictIntent } from './silas-autopilot.js';
import { canonicalGitLabMrUrl } from './gitlab-conflict.js';
import { isVerdictRungRule, parseSilasRouteRuleId, strictOptStrField } from './silas-rules.js';
import type { WorktreePort } from './worktree-port.js';
import {
  CoverageCarryJobError,
  CoverageCarryRequestError,
  parseCoverageCarryRequest,
  parseReviewDelta,
  REVIEW_INPUT_LENSES,
  ReviewDeltaError,
  ReviewReplacementError,
  parseReviewReplacement,
  ReviewHeadFailingError,
  ReviewSourceUnavailableError,
  ReviewSourceUnwiredError,
  type ReviewRequiredInput,
  type ReviewSourcePackage,
} from './review-source.js';
import { PR_EVIDENCE_OPT_OUT, PrEvidenceRefusedError } from '../review-inputs/pr-evidence.js';
import type { PacingGate, RetrySettlement } from '../runtime/pacing.js';
import { childRefusalStatus, type ChildWorkerService } from './child-workers.js';
import { REVIEW_EVIDENCE_MAX_FILES, type ReviewEvidenceRequest } from '../review-inputs/evidence.js';
import { BlindInputRefusal, parseBlindInputPackage } from './blind-input.js';
import type { PropertyCampaignService } from './property-campaigns.js';
import { parseBriefingReviewBlock, type BriefingReviewProvenance } from '../briefing-review/gate.js';
import { BriefingReviewError } from '../briefing-review/types.js';
import type { BriefingReviewService } from '../briefing-review/service.js';
import { planIdOfIntakeId } from '../plans/build-slice.js';
import { TaskProfileError, TaskProfileMissingError, taskProfileEventPayload } from '../game-dev.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Dispatch HTTP surface (EPICS E8 story 2): the authenticated, thin API
 * the Gru chat surface (and the phone) drives the heist flow through.
 * Reads live on the board's own /api surface — this hook owns only the
 * flow endpoints under /api/dispatch.
 */

/** Silas's ops surface (E8 follow-through; owner ruling 2026-09-21): the
 * narrow, authenticated endpoints the hosted silas session drives through
 * its bash tool. No new powers beyond the silas authority (dispatch, track,
 * close, escalate) — every action lands in the ledger as a silas.* event. */
export interface SilasOpsSurface {
  readonly registry: DirectiveRegistry;
  readonly worktrees: WorktreePort;
  readonly notifications: NotificationCenter;
  /** Provider-recovery claim surface (the guarded continuation
   * transition): absent = the claim endpoint answers 503 (sensor not
   * wired). */
  readonly providerRecovery?: {
    claim(waitId: string, by: string): Promise<unknown>;
  };
  /** The supervisor's guarded owned re-arm for the silas slot. */
  readonly slotReArm?: { ownedProviderReArm(agentId: string, waitId: string): boolean };
  /** Read-only digest computation for GET /api/silas/digest (issue #217):
   * returns the digest a wake prompt's delta points at. Absent = the
   * endpoint answers 503. */
  readonly digest?: () => Promise<SilasOpsDigest>;
}

export interface DispatchServerOptions {
  readonly config: GruCommandConfig;
  readonly dispatch: DispatchService;
  readonly wave: WaveRunner;
  /** The record of record — silas.* attribution events land here. */
  readonly ledger: LedgerApi;
  /** #678: this boot's job tokens. A job token is accepted on a lane's
   * review routes only, for its own job (the list is in src/job-token.ts);
   * anywhere else it is a named 403. Absent = no job token verifies (401). */
  readonly jobTokens?: JobTokenAuthority;
  /** #704: the open waits of a lane for its reviews and CI. Absent =
   * `POST /api/dispatch/jobs/<job>/wait` answers 503 (not hosted). */
  readonly reviewWaits?: ReviewWaits;
  /** Provider pacing: worker (minion turn) admission gate for directive
   * deliveries and re-briefs. Absent = off. */
  readonly workerGate?: PacingGate;
  /** Supervisor's fresh queued/backoff producer ownership for retirement. */
  readonly pendingProducerBlockers: DirectiveProgressDeps['pendingProducerBlockers'];
  /** Canceled-request closeout (#523, #564): the directive readback names the
   * path a binning request would take, and the keep-parked closeout route
   * drives one request's closeout without binning. Absent = the readback omits
   * `closeout` and `POST /api/silas/directives/{request}/closeout` answers 503. */
  readonly closeout?: Pick<CanceledRequestCloseout, 'describe' | 'requestBinning'>;
  /** Provider pacing: bounded settlement of an automatic rate-limit retry
   * covering a just-delivered directive/re-brief turn (supervisor-backed
   * in production). The route records delivered only for 'none'/'recovered'. */
  readonly retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  /** Issue #161: tracked child workers. Absent = /api/dispatch/child*
   * answers 503 (the child-worker subsystem is not hosted). */
  readonly childWorkers?: ChildWorkerService;
  /** Absent = /api/silas/* answers 503 (silas ops not hosted). */
  readonly silasOps?: SilasOpsSurface;
  /** Owner approvals (#523): the service behind /api/owner-approvals*, hosted
   * where Silas ops are. The server authenticates; the service owns the rest.
   * Absent = /api/owner-approvals* answers 503. */
  readonly ownerApprovals?: { handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> };
  /** Durable pipeline queue surface (approved j-239/j-1064); absent =
   * /api/pipeline/* answers 503 (queue not hosted in this build). */
  readonly pipeline?: PipelineService;
  /** Preview remains read-only; approval is a separate explicit boundary. */
  readonly intake?: IntakeService;
  readonly intakeApproval?: IntakeApprovalService;
  /** Intake slicing (#429): commission a planning minion, accept its breakdown. */
  readonly intakeSlicing?: IntakeSlicingService;
  /** Owner pairing-token actions only; never exposed as reviewer tools. */
  readonly propertyCampaigns?: PropertyCampaignService;
  /** Nefario, the pre-dispatch briefing review (GH-505). Absent =
   * /api/briefing-review* answers 503 (not hosted) and /api/dispatch gates
   * nothing. */
  readonly briefingReview?: BriefingReviewService;
  /** Book of Lessons injection for directives/re-briefs (pointers only). */
  readonly lessons?: LessonsReferencePort;
  /** Observe the actual continued physical session through the shared
   * read-only blind-coverage port; absent = no observation. */
  readonly observeBlindTurn?: (jobId: string, sessionFile: string | null) => void;
  readonly log?: Log;
}

export interface DispatchServer {
  /** First-mounted hook: claims /api/dispatch*, passes everything else. */
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
  dispose(): void;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** #678: who calls a route that takes a job token as well as the instance token. */
type Caller = { readonly kind: 'instance' } | { readonly kind: 'job'; readonly jobId: string };

/** #678: why a job token may not make this dispatch, or null when it may: a
 * review (`deliverable: "review"`) of its own job (`parent_job_id`), owed to
 * its own job (`commissioner`/`by`, when given), and not under the id of a
 * job that is not one of its reviews. */
function jobTokenDispatchRefusal(body: Record<string, unknown>, jobId: string, existingParent: (id: string) => string | null | undefined): string | null {
  if (body['deliverable'] !== 'review') {
    return `a job token commissions review dispatches only (deliverable "review"), got ${JSON.stringify(body['deliverable'] ?? null)}`;
  }
  if (body['parent_job_id'] !== jobId) {
    return `a job token commissions reviews of its own job only: parent_job_id must be "${jobId}", got ${JSON.stringify(body['parent_job_id'] ?? null)}`;
  }
  for (const field of ['commissioner', 'by'] as const) {
    if (Object.hasOwn(body, field) && body[field] !== null && body[field] !== jobId) {
      return `a job token's reviews are owed to its own job: ${field} must be "${jobId}" when given, got ${JSON.stringify(body[field])}`;
    }
  }
  const reviewJobId = body['job_id'];
  if (typeof reviewJobId === 'string') {
    const parent = existingParent(reviewJobId);
    if (parent !== undefined && parent !== jobId) {
      return `job "${reviewJobId}" exists and is not a review job "${jobId}" commissioned`;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function optStrField(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** A present-but-malformed optional field is a 400, never a silent drop:
 * safety-relevant fields (an owner hold) must never degrade into their
 * absent default (Perkins r1 blocker 2). */
function optStrFieldStrict(body: Record<string, unknown>, field: string): string | undefined {
  if (!(field in body)) return undefined;
  const value = body[field];
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a string when present`);
  }
  return value.trim() === '' ? undefined : value;
}

/** #799: the optional task profile a dispatch or enqueue names. Present, it
 * must be a non-empty string (a 400 otherwise, never a silent drop). */
function profileField(body: Record<string, unknown>): { readonly profile?: string } | { readonly invalid: string } {
  if (!Object.hasOwn(body, 'profile')) return {};
  const value = body['profile'];
  if (typeof value !== 'string' || value.trim() === '') {
    return { invalid: `profile must be a non-empty task profile name when present (got ${JSON.stringify(value ?? null)})` };
  }
  return { profile: value.trim() };
}

/** #799: a task profile that cannot apply is a refusal before any effect it
 * names, never a 500; a game job that names none is offered the profiles it
 * can name. */
function refuseTaskProfile(res: ServerResponse, error: TaskProfileError): void {
  json(res, 422, {
    error: 'task_profile_refused',
    detail: error.message,
    profile: error.profile,
    ...(error instanceof TaskProfileMissingError
      ? { profiles: error.profiles.map((choice) => ({ profile: choice.profile, runtime: choice.runtime, model: choice.model })) }
      : {}),
    retry_authorized: false,
  });
}

/** The six write-boundary expectations of a retirement body. A live row
 * needs all of them (a 400 names the missing ones). A row retired before
 * they existed (its recorded authority epoch is null) replays with none, or
 * all null. Generation, plan revision and obligation state are null together
 * when no recovery obligation exists. Hashes are lowercased like every other
 * digest. */
function retirementContextFields(body: Record<string, unknown>, row: DirectiveRequestRecord):
  Partial<Pick<DirectiveRetirementIntent, keyof typeof DIRECTIVE_RETIREMENT_CONTEXT>> {
  const fields = Object.values(DIRECTIVE_RETIREMENT_CONTEXT);
  if (row.state === 'retired' && row.retireExpectedAuthorityEpoch === null &&
      fields.every((field) => body[field] === undefined || body[field] === null)) return {};
  const missing = fields.filter((field) => body[field] === undefined);
  if (missing.length > 0) throw new Error(`directive retirement requires ${missing.join(', ')} from fresh readback`);
  const count = (field: string, nullable: boolean): number | null => {
    const value = body[field];
    if (nullable && value === null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${field} must be a non-negative safe integer${nullable ? ' or null' : ''}`);
    }
    return value;
  };
  const generation = count('expected_generation', true);
  const planRevision = count('expected_plan_revision', true);
  const obligationState = body['expected_obligation_state'];
  if (obligationState !== null && (typeof obligationState !== 'string' || !isObligationState(obligationState))) {
    throw new Error('expected_obligation_state must be an obligation state or null');
  }
  if ((generation === null) !== (planRevision === null) || (generation === null) !== (obligationState === null)) {
    throw new Error('expected_generation, expected_plan_revision and expected_obligation_state are null together (no recovery obligation) or all set');
  }
  const contract = body['expected_contract_sha256'];
  const contractSha256 = typeof contract === 'string' ? contract.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/u.test(contractSha256)) throw new Error('expected_contract_sha256 must be a SHA-256 hex digest');
  return { expectedGeneration: generation, expectedPlanRevision: planRevision, expectedObligationState: obligationState,
    expectedAuthorityEpoch: count('expected_authority_epoch', false) as number, expectedWorkRevision: count('expected_work_revision', false) as number,
    expectedContractSha256: contractSha256 };
}

/** Owner attribution, as every owner-reserved route requires it: the shared
 * bearer is not identity, so the owner says so explicitly. */
function ownerConfirmed(body: Record<string, unknown>): boolean {
  return isOwnerDecision({ by: body['by'], confirmIntent: body['confirm_intent'] });
}

/** The recorded retirement facts every retired-row readback carries, so a
 * lost-response retry rebuilds the exact intent from any of them. */
function retirementReadback(record: DirectiveRequestRecord): Record<string, unknown> {
  return {
    admission_class: directiveAdmissionClass(record),
    retired_at: record.retiredAt,
    retired_by: record.retiredBy,
    retire_reason: record.retireReason,
    retire_expected_state: record.retireExpectedState,
    retire_expected_head: record.retireExpectedHead,
    retire_expected_generation: record.retireExpectedGeneration,
    retire_expected_plan_revision: record.retireExpectedPlanRevision,
    retire_expected_obligation_state: record.retireExpectedObligationState,
    retire_expected_authority_epoch: record.retireExpectedAuthorityEpoch,
    retire_expected_work_revision: record.retireExpectedWorkRevision,
    retire_expected_contract_sha256: record.retireExpectedContractSha256,
    hold_released_by: record.holdReleasedBy,
    hold_released_at: record.holdReleasedAt,
  };
}

/** The canceled-request closeout member of the directive readback: the path
 * a binning request takes for this request's job, whether the closeout would
 * proceed, why not, the current intent's mode and the latest intent. */
function closeoutReadback(closeout: Pick<CanceledRequestCloseout, 'describe'>, requestId: string): Record<string, unknown> {
  const { path, eligible, blockers, mode, intent } = closeout.describe(requestId);
  return { path, eligible, blockers, mode, intent: intent === null ? null : closeoutIntentView(intent) };
}

function abandonmentReadback(record: DirectiveRequestRecord): Record<string, unknown> {
  return {
    admission_class: directiveAdmissionClass(record),
    abandoned_at: record.abandonedAt,
    abandoned_by: record.abandonedBy,
    abandon_reason: record.abandonReason,
    hold_released_by: record.holdReleasedBy,
    hold_released_at: record.holdReleasedAt,
  };
}

const ABANDONED_NOTE = 'abandoned by the owner: outcome, native effects and producer custody stay UNKNOWN — ' +
  'no completion, no no-effect and no cessation is claimed; the id never re-runs';

/** A typed retirement/abandonment refusal or missing request as its HTTP
 * answer; false for any other error. An incomplete context is a malformed
 * body (400); every other refusal is a 409 naming its live ownership. */
function directiveControlRefusal(res: ServerResponse, error: unknown): boolean {
  if (error instanceof DirectiveRetirementError) {
    if (error.code === 'incomplete_context') json(res, 400, { error: 'bad_request', detail: error.message });
    else json(res, 409, { error: error.code, detail: error.message, ...(error.blockers.length > 0 ? { blockers: error.blockers } : {}) });
    return true;
  }
  if (error instanceof RecordNotFound) {
    json(res, 404, { error: 'not_found', detail: error.message });
    return true;
  }
  return false;
}

/** Issue #161: the wire shape of one tracked child worker (snake_case,
 * like the rest of the dispatch API). */
function childView(record: ChildWorkerRecord): Record<string, unknown> {
  return {
    id: record.id,
    agent_id: record.agentId,
    parent_agent_id: record.parentAgentId,
    job_id: record.jobId,
    purpose: record.purpose,
    authority: record.authority,
    task: record.task,
    label: record.label,
    idempotency_key: record.idempotencyKey,
    state: record.state,
    worktree_id: record.worktreeId,
    branch: record.branch,
    session_file: record.sessionFile,
    result_state: record.resultState,
    result_summary: record.resultSummary,
    result_ref: record.resultRef,
    created_at: record.createdAt,
    admitted_at: record.admittedAt,
    started_at: record.startedAt,
    finished_at: record.finishedAt,
    updated_at: record.updatedAt,
  };
}

function optBoolField(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function optStrArray(body: Record<string, unknown>, field: string): readonly string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error(`${field} must be an array of non-empty strings`);
  }
  return value as readonly string[];
}

/** Arm-time private evidence references: service-managed upload identities
 * with an honest purpose and a consent reference. Shape/bounds are checked
 * here; identity/media/bytes are validated at freeze (where a failure can
 * never leave partial evidence). */
function optEvidenceField(body: Record<string, unknown>): readonly ReviewEvidenceRequest[] | undefined {
  const value = body['evidence'];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('evidence must be a non-empty array when supplied');
  }
  if (value.length > REVIEW_EVIDENCE_MAX_FILES) {
    throw new Error(`evidence carries more than ${REVIEW_EVIDENCE_MAX_FILES} attachments`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`evidence[${index}] must be an object`);
    }
    const object = entry as Record<string, unknown>;
    const allowed = new Set(['upload_path', 'purpose', 'consent_ref', 'captured_at']);
    for (const key of Object.keys(object)) {
      if (!allowed.has(key)) throw new Error(`evidence[${index}] has unknown field "${key}"`);
    }
    const uploadPath = object['upload_path'];
    const purpose = object['purpose'];
    const consentRef = object['consent_ref'];
    const capturedAt = object['captured_at'];
    if (typeof uploadPath !== 'string' || uploadPath.trim() === '') {
      throw new Error(`evidence[${index}].upload_path must be a non-empty string`);
    }
    if (typeof purpose !== 'string' || purpose.trim() === '') {
      throw new Error(`evidence[${index}].purpose must be a non-empty string`);
    }
    if (typeof consentRef !== 'string' || consentRef.trim() === '') {
      throw new Error(`evidence[${index}].consent_ref must be a non-empty string`);
    }
    if (capturedAt !== undefined && (typeof capturedAt !== 'string' || capturedAt.trim() === '')) {
      throw new Error(`evidence[${index}].captured_at must be a non-empty string when supplied`);
    }
    return {
      uploadPath,
      purpose,
      consentRef,
      ...(typeof capturedAt === 'string' ? { capturedAt } : {}),
    };
  });
}

/** Issue #317: `required_inputs` — [{path, lens}] content the review needs.
 * Only claims-needed lenses may declare inputs; a blind lens is refused here
 * so a missing spec can never become a reason to feed claims to it (#316). */
function optRequiredInputs(body: Record<string, unknown>): readonly ReviewRequiredInput[] | undefined {
  const value = body['required_inputs'];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error('required_inputs must be a non-empty array when supplied');
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error(`required_inputs[${index}] must be an object`);
    const { path, lens, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length > 0) throw new Error(`required_inputs[${index}] has unknown field "${Object.keys(rest)[0]}"`);
    if (typeof path !== 'string' || path.trim() === '' || path.startsWith('/') || path.split('/').includes('..')) {
      throw new Error(`required_inputs[${index}].path must be a non-empty repo-relative path`);
    }
    if (typeof lens !== 'string' || !(REVIEW_INPUT_LENSES as readonly string[]).includes(lens)) {
      throw new Error(`required_inputs[${index}].lens must be one of ${REVIEW_INPUT_LENSES.join('|')} (blind lenses never receive claims inputs)`);
    }
    return { path, lens: lens as ReviewRequiredInput['lens'] };
  });
}

/** Issue #317: `source_package` — {path, sha256} of a hash-pinned bundle. */
function optSourcePackage(body: Record<string, unknown>): ReviewSourcePackage | undefined {
  const value = body['source_package'];
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('source_package must be an object');
  const { path, sha256, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new Error(`source_package has unknown field "${Object.keys(rest)[0]}"`);
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('source_package.path must be an absolute path');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(sha256)) throw new Error('source_package.sha256 must be 64 hex characters');
  return { path, sha256 };
}

/** The optional explicit completion intent on phase-authorizing requests.
 * Absent = ordinary flow; malformed = fail loud (the handler answers 400
 * BEFORE any job/side effect runs). */
/** Validate the optional deliverable kind (E19): presence is checked
 * FIRST so a present null/number/blank fails loud — never silently
 * defaulting an implementation lane into a carve-out (or a review lane
 * into PR debt). */
function deliverableField(body: Record<string, unknown>): JobDeliverable | undefined {
  if (!Object.hasOwn(body, 'deliverable')) return undefined;
  const raw = body['deliverable'];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`deliverable must be a non-empty string of pr|review|artifact|investigation (got ${JSON.stringify(raw)})`);
  }
  const value = raw.trim();
  if (value !== 'pr' && value !== 'review' && value !== 'artifact' && value !== 'investigation') {
    throw new Error(`deliverable must be one of pr|review|artifact|investigation (got "${value}")`);
  }
  return value;
}

/** The optional megaminion parent. Unlike the blank-means-absent idiom of
 * display_name, a PRESENT parent_job_id must name a job: a blank, null or
 * non-string value is a 400 — never a reviewer silently filed as an
 * unrelated top-level heist. */
function parentJobIdField(body: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(body, 'parent_job_id')) return undefined;
  const raw = body['parent_job_id'];
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`parent_job_id must be a non-empty job id when present (got ${JSON.stringify(raw)})`);
  }
  return raw.trim();
}

/** A dispatch correction's request shape (#640), parsed before any
 * mutation: `{ body, supersedes?, approval: { by, reference } }`. Approval
 * is required, and an unknown field is refused so a misspelt `supersedes`
 * can never be dropped silently. The content rules are the ledger's. */
function parseDispatchCorrection(raw: unknown, what: string): DispatchCorrection {
  const invalid = (detail: string): CorrectionRefusedError =>
    new CorrectionRefusedError('correction_invalid', `correction refused: ${detail}`);
  if (!isRecord(raw)) throw invalid(`${what} must be an object { body, supersedes?, approval: { by, reference } }`);
  const unknownField = Object.keys(raw).find((key) => key !== 'body' && key !== 'supersedes' && key !== 'approval');
  if (unknownField !== undefined) throw invalid(`${what} has an unknown field "${unknownField}"`);
  const approval = isRecord(raw['approval']) ? raw['approval'] : null;
  const by = approval === null ? undefined : optStrField(approval, 'by');
  const reference = approval === null ? undefined : optStrField(approval, 'reference');
  if (by === undefined || reference === undefined) throw invalid(`${what}.approval {by, reference} is required`);
  const body = raw['body'];
  if (typeof body !== 'string' || body.trim() === '') throw invalid(`${what}.body must be a non-empty string`);
  const supersedes = raw['supersedes'];
  if (supersedes !== undefined && (!Array.isArray(supersedes) || !supersedes.every((entry) => typeof entry === 'string' && entry.trim() !== ''))) {
    throw invalid(`${what}.supersedes must be an array of non-empty strings`);
  }
  return { body, ...(supersedes === undefined ? {} : { supersedes: supersedes as readonly string[] }), approval: { by, reference } };
}

/** One named answer for every refused correction: nothing was written. */
function refuseCorrection(res: ServerResponse, error: CorrectionRefusedError): void {
  const status = error.code === 'pipeline_correction_too_late' || error.code === 'pipeline_correction_conflict' ||
    error.code === 'pipeline_supersession_conflict' ? 409 : 400;
  json(res, status, { error: error.code, detail: error.message });
}

function completionHandoffField(body: Record<string, unknown>): CompletionHandoffIntent | undefined {
  const value = body['completion_handoff'];
  if (value === undefined) return undefined;
  return parseCompletionHandoffIntent(value);
}

/** Pipeline prerequisites arrive as a JSON array of `{id, milestone}`;
 * validated by the SAME codec the ledger persists (fail loud on any
 * typo'd milestone rather than silently treating it as unmet). */
function optPrerequisitesField(body: Record<string, unknown>): readonly PipelinePrerequisite[] | undefined {
  const value = body['prerequisites'];
  if (value === undefined) return undefined;
  try {
    return parsePipelinePrerequisites(JSON.stringify(value));
  } catch (error) {
    throw new Error(`prerequisites: ${String(error instanceof Error ? error.message : error)}`);
  }
}

export function createDispatchServer(options: DispatchServerOptions): DispatchServer {
  const log = options.log ?? (() => {});
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const inFlight = new Set<Promise<unknown>>();
  const directiveControllers = new Set<AbortController>();

  function bearerToken(req: IncomingMessage): string | null {
    return bearerOf(req);
  }

  /**
   * The pairing token is the ONLY HTTP authority for the child-worker
   * routes. Issue #161's parent-facing surface is GC-mediated instead: a
   * parent session gets the `request_child_worker` / `list_child_workers`
   * / `cancel_child_worker` tools bound to its identity by closure, so no
   * bearer secret is ever written into (or readable from) session space.
   */
  function authed(req: IncomingMessage, res: ServerResponse): boolean {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return false;
    }
    const token = bearerToken(req);
    if (token !== null && !tokenMatches(token, tokenHash) && isJobTokenShaped(token)) {
      // #678: a job token is refused by name off its own routes, never
      // treated as (or retried against) instance authority.
      json(res, 403, JOB_TOKEN_ROUTE_REFUSED);
      return false;
    }
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  /**
   * #678: who calls a route that also takes a job token — the instance, or
   * the job a current job token names — or null with the refusal written. A
   * token GC did not mint in this boot is `401 job_token_invalid`; one whose
   * job is terminal is `403 job_token_expired`.
   */
  function caller(req: IncomingMessage, res: ServerResponse, path: string): Caller | null {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return null;
    }
    const token = bearerToken(req);
    if (token !== null && tokenMatches(token, tokenHash)) return { kind: 'instance' };
    if (token === null || !isJobTokenShaped(token)) {
      json(res, 401, { error: 'unauthorized' });
      return null;
    }
    const jobId = options.jobTokens?.jobOf(token) ?? null;
    const job = jobId === null ? null : options.ledger.getJob(jobId);
    if (jobId === null || job === null) {
      log('warn', 'job token refused', { code: 'job_token_invalid', path });
      json(res, 401, {
        error: 'job_token_invalid',
        detail: 'This job token is not current: GC mints new job tokens when the service restarts, and the next turn of your lane carries the current one in GRU_JOB_TOKEN.',
      });
      return null;
    }
    if (isJobTerminal(job.status)) {
      log('warn', 'job token refused', { code: 'job_token_expired', job: jobId, status: job.status, path });
      json(res, 403, {
        error: 'job_token_expired', job_id: jobId,
        detail: `job "${jobId}" is ${job.status}: its job token no longer authorizes anything`,
      });
      return null;
    }
    return { kind: 'job', jobId };
  }

  /** #678: a job token used on another job — refused by name, nothing written. */
  function refuseJobScope(res: ServerResponse, jobId: string, path: string, detail: string): true {
    log('warn', 'job token refused', { code: 'job_token_scope_refused', job: jobId, path, detail });
    json(res, 403, { error: 'job_token_scope_refused', job_id: jobId, detail, retry_authorized: false });
    return true;
  }

  /** #678: whether a caller may see a job's review: the instance always, a
   * job token only for a review its own job commissioned as parent. */
  function seesReview(who: Caller, reviewJobId: string): boolean {
    return who.kind === 'instance' || options.ledger.getJob(reviewJobId)?.parentJobId === who.jobId;
  }

  /** #678: whether a job token's job commissioned a report and owes its
   * disposition: the report is nested under it and owed to it. */
  function commissionedBy(who: Caller & { readonly kind: 'job' }, reportJobId: string): boolean {
    const report = options.ledger.getJob(reportJobId);
    return report !== null && report.parentJobId === who.jobId && report.commissioner === who.jobId;
  }

  function readBody(req: IncomingMessage, destroyOnLimit = true): Promise<Record<string, unknown>> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        seen += chunk.length;
        if (seen > 512 * 1024) {
          rejected = true;
          chunks.length = 0;
          rejectBody(new Error('request body exceeds 512 KiB'));
          if (destroyOnLimit) req.destroy();
          else req.pause();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (rejected) return;
        if (chunks.length === 0) {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            rejectBody(new Error('request body must be a JSON object'));
            return;
          }
          resolveBody(parsed as Record<string, unknown>);
        } catch (error) {
          rejectBody(new Error(`request body is not valid JSON: ${String(error)}`));
        }
      });
      req.on('error', (error) => {
        if (!rejected) rejectBody(error);
      });
    });
  }

  function track(promise: Promise<unknown>): void {
    inFlight.add(promise);
    void promise.finally(() => inFlight.delete(promise)).catch(() => {});
  }

  /** #678: where a review request is read back. */
  function reviewRequestPath(jobId: string): string {
    return `/api/dispatch/jobs/${encodeURIComponent(jobId)}/review-request`;
  }

  /** #678: the answer to a review request whose job already exists, or whose
   * id another job already holds — the recorded request when this is the
   * same one again, else a named conflict. Null for a new request. Neither
   * answer writes anything. */
  function reviewRequestReplay(jobId: string, requestId: string, payloadSha256: string, who: Caller): { readonly status: number; readonly body: Record<string, unknown> } | null {
    const conflict = (detail: string) => ({
      status: 409,
      body: { error: 'review_request_conflict', job_id: jobId, request_id: requestId, detail, retry_authorized: false },
    });
    // A conflict with a review on the record names it: a retry that changed
    // its ids or its body reads that review back instead of making another.
    const existing = (owner: string, ownerRequest: string): Record<string, unknown> =>
      ({ readback: reviewRequestPath(owner), state: recordedReviewRequest(owner, ownerRequest).state });
    if (options.ledger.getJob(jobId) === null) {
      const owner = options.ledger.reviewRequestJob(requestId);
      if (owner === null) return null;
      // #678: a job token is told nothing about another job's review.
      if (!seesReview(who, owner)) {
        return conflict(`request id "${requestId}" is already used by another job's review; a different review takes a new request id.`);
      }
      const answer = conflict(`request id "${requestId}" already names job "${owner}". If this is the same review, read it back there; a different review takes a new request id.`);
      return { ...answer, body: { ...answer.body, ...existing(owner, requestId) } };
    }
    // #678: a job a job token may not see (another lane created it first in a
    // race) is a conflict that names none of its records.
    if (!seesReview(who, jobId)) {
      return conflict(`job "${jobId}" already exists and is not a review of your job; a different review takes a new job id and request id.`);
    }
    const recorded = options.ledger.getJobReviewRequest(jobId);
    if (recorded === null) {
      return conflict(`job "${jobId}" already exists and was not created by a review request. If this is the same review, it is that job; a different review takes a new job id.`);
    }
    if (recorded.requestId !== requestId) {
      const answer = conflict(`job "${jobId}" was created by request "${recorded.requestId}", not "${requestId}". If this is the same review, read it back; a different review takes a new job id and request id.`);
      return { ...answer, body: { ...answer.body, ...existing(jobId, recorded.requestId) } };
    }
    const readback = recordedReviewRequest(jobId, requestId);
    if (recorded.payloadSha256 !== payloadSha256) {
      // The same review sent again with a body that differs: it exists, so
      // the answer points at it instead of inviting a second reviewer.
      return {
        status: 409,
        body: {
          error: 'review_request_conflict', job_id: jobId, request_id: requestId, retry_authorized: false,
          detail: `request "${requestId}" of job "${jobId}" is already on the record with a different body. ` +
            'This review exists: read it back and never send it again with a changed body. Only a different review takes a new job id and request id.',
          readback: reviewRequestPath(jobId), state: readback.state,
        },
      };
    }
    return { status: 200, body: { replayed: true, readback: reviewRequestPath(jobId), ...readback } };
  }

  /** A recorded request's readback; a record that cannot be read back fails
   * loudly, never as an empty answer. */
  function recordedReviewRequest(jobId: string, requestId: string): ReviewRequestReadback {
    const readback = options.dispatch.reviewRequest(jobId);
    if (readback === null) throw new Error(`review request "${requestId}" of job "${jobId}" is recorded but cannot be read back`);
    return readback;
  }

  /** Validate the optional attribution field: only 'silas' records silas.*
   * ledger events; any other non-empty value is accepted and inert. */
  function byField(body: Record<string, unknown>): string | undefined {
    return optStrField(body, 'by');
  }

  /** #680 M1: a NEW writer request on a lane whose implementer holds an
   * open provider policy stop is refused up front with a named 409 (the
   * stop and the exit), never accepted only to be quarantined. */
  function policyStoppedLane(res: ServerResponse, jobId: string, writer: string): boolean {
    const stop = options.ledger.openPolicyStop(jobId);
    if (stop === null) return false;
    const refusal = new ProviderPolicyStoppedError(jobId, stop.agentId, stop.stopSeq, writer);
    json(res, refusal.status, { error: refusal.code, detail: refusal.message, agent_id: stop.agentId, stop_seq: stop.stopSeq });
    return true;
  }

  /** The silas ops surface, or null with a 503 already written — the
   * endpoints are hosted only when silas is enabled in config. */
  function silasOpsOr503(res: ServerResponse): SilasOpsSurface | null {
    if (options.silasOps === undefined) {
      json(res, 503, { error: 'silas_ops_not_hosted', detail: 'silas ops are not hosted on this service' });
      return null;
    }
    return options.silasOps;
  }

  /** The pipeline surface, or null with a 503 already written. */
  function pipelineOr503(res: ServerResponse): PipelineService | null {
    if (options.pipeline === undefined) {
      json(res, 503, { error: 'pipeline_not_hosted', detail: 'the durable pipeline queue is not hosted on this service' });
      return null;
    }
    return options.pipeline;
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path === '/api/owner-approvals' || path.startsWith('/api/owner-approvals/')) {
      if (!authed(req, res)) return true;
      const approvals = options.ownerApprovals;
      if (approvals === undefined) {
        json(res, 503, { error: 'owner_approvals_not_hosted', detail: 'owner approvals are not hosted on this service' });
        return true;
      }
      return approvals.handle(req, res, path);
    }
    const property = /^\/api\/jobs\/([^/]+)\/property-campaigns(?:\/([^/]+)(?:\/(execute|repair|retain))?)?$/u.exec(path);
    if (property !== null) {
      if (!authed(req, res)) return true;
      const service = options.propertyCampaigns;
      if (service === undefined) { json(res, 503, { error: 'property_campaigns_not_hosted' }); return true; }
      const jobId = decodeURIComponent(property[1]!);
      const id = property[2] === undefined ? undefined : decodeURIComponent(property[2]);
      const action = property[3] as 'execute' | 'repair' | 'retain' | undefined;
      if (req.method === 'GET' && id !== undefined && action === undefined) { json(res, 200, service.read(jobId, id)); return true; }
      if (req.method === 'POST' && id === undefined) { json(res, 201, service.propose(jobId, await readBody(req))); return true; }
      if (req.method === 'POST' && id !== undefined && action !== undefined) { json(res, 200, await service.decide(jobId, id, action, await readBody(req))); return true; }
      return false;
    }
    if (path === '/api/intake' || path.startsWith('/api/intake/')) {
      if (!authed(req, res)) return true;
      const intake = options.intake;
      if (intake === undefined) {
        json(res, 503, { error: 'intake_not_hosted', detail: 'native intake preview is not hosted on this service' });
        return true;
      }
      try {
        // Each approval of a plan's build has the intake id
        // `<planId>.<approvalId>`, and a plan's build is the owner's to
        // approve on the Plan page (#693 phase 3): no intake route makes,
        // refines, reads, diffs, decides or slices a request under a plan's id.
        const refusePlanIntakeId = (intakeId: string): void => {
          if (options.ledger.planExists(planIdOfIntakeId(intakeId))) {
            throw new IntakeError('intake_plan_source', 'This intake id is a plan\'s: its build is the owner\'s to approve on the Plan page, never through intake\'s routes', 409);
          }
        };
        if (req.method === 'POST' && ['/api/intake/preview', '/api/intake/revision', '/api/intake/review', '/api/intake/reject', '/api/intake/approve', '/api/intake/slice', '/api/intake/slice/result'].includes(path)) {
          let body: Record<string, unknown>;
          try { body = await readBody(req, false); } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new IntakeError('intake_invalid_request', message, message.includes('exceeds 512 KiB') ? 413 : 400);
          }
          if (typeof body['intakeId'] === 'string') refusePlanIntakeId(body['intakeId']);
          if (path === '/api/intake/preview' || path === '/api/intake/revision') {
            json(res, 200, await (path.endsWith('/preview') ? intake.preview(body) : intake.revise(body)) as unknown as Record<string, unknown>);
          } else if (path === '/api/intake/slice' || path === '/api/intake/slice/result') {
            const slicing = options.intakeSlicing;
            if (slicing === undefined) throw new IntakeError('intake_slicing_not_hosted', 'Intake slicing is not hosted on this service', 503);
            if (path === '/api/intake/slice') {
              const commission = await slicing.commission(body);
              json(res, commission.dispatched ? 202 : 200, commission as unknown as Record<string, unknown>);
            } else json(res, 200, await slicing.submit(body) as unknown as Record<string, unknown>);
          } else {
            const approval = options.intakeApproval;
            if (approval === undefined) throw new IntakeError('intake_approval_not_hosted', 'Explicit intake approval is not hosted on this service', 503);
            const result = path.endsWith('/approve') ? approval.approve(body) : path.endsWith('/reject') ? approval.reject(body) : approval.review(body);
            json(res, 200, result as unknown as Record<string, unknown>);
          }
          return true;
        }
        const reviewRead = /^\/api\/intake\/([^/]+)\/review$/u.exec(path);
        if (req.method === 'GET' && reviewRead !== null) {
          if ((req.url?.length ?? 0) > 8192) throw new IntakeError('intake_invalid_request', 'intake URL exceeds 8 KiB');
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
          for (const key of params.keys()) if (!['repoPath', 'token'].includes(key) || params.getAll(key).length !== 1) throw new IntakeError('intake_invalid_request', 'unsupported or duplicated review query parameter');
          if (!params.get('repoPath')) throw new IntakeError('intake_invalid_request', 'missing repoPath');
          const reviewIntakeId = decodeURIComponent(reviewRead[1]!);
          refusePlanIntakeId(reviewIntakeId);
          if (options.intakeApproval === undefined) throw new IntakeError('intake_approval_not_hosted', 'Explicit intake approval is not hosted on this service', 503);
          json(res, 200, options.intakeApproval.read(params.get('repoPath')!, reviewIntakeId, params.get('token') ?? undefined) as unknown as Record<string, unknown>);
          return true;
        }
        const read = /^\/api\/intake\/([^/]+)\/requests\/([^/]+)$/u.exec(path);
        const diff = /^\/api\/intake\/([^/]+)\/diff$/u.exec(path);
        if (req.method === 'GET' && (read !== null || diff !== null)) {
          if ((req.url?.length ?? 0) > 8192) throw new IntakeError('intake_invalid_request', 'intake URL exceeds 8 KiB');
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
          const keys = read !== null ? ['repoPath'] : ['repoPath', 'from', 'to'];
          for (const key of params.keys()) {
            if (!keys.includes(key) || params.getAll(key).length !== 1) throw new IntakeError('intake_invalid_request', 'unsupported or duplicated intake query parameter');
          }
          for (const key of keys) if (!params.get(key)) throw new IntakeError('intake_invalid_request', `missing intake query parameter ${key}`);
          const readIntakeId = read !== null ? decodeURIComponent(read[1]!) : decodeURIComponent(diff![1]!);
          refusePlanIntakeId(readIntakeId);
          const result = read !== null
            ? intake.read(params.get('repoPath')!, readIntakeId, decodeURIComponent(read[2]!))
            : intake.diff(params.get('repoPath')!, readIntakeId, params.get('from')!, params.get('to')!);
          json(res, 200, result as unknown as Record<string, unknown>);
          return true;
        }
        json(res, 404, { error: 'intake_not_found', detail: 'unsupported intake route' });
      } catch (error) {
        if (error instanceof IntakeError) {
          if (error.status === 413) {
            res.setHeader('connection', 'close');
            const socket = req.socket;
            // Flush the named response, then terminate even an unfinished
            // chunked sender. Merely pausing/draining leaves it alive forever.
            res.once('finish', () => socket.destroySoon());
          }
          json(res, error.status, { error: error.code, detail: error.message, ...(error instanceof IntakePartialFailure ? { readback: error.readback } : {}) });
        } else if (error instanceof URIError) json(res, 400, { error: 'intake_invalid_request', detail: 'malformed percent escape in intake identity' });
        // #799: an approval whose heists the pipeline would refuse (a game
        // repository's heist with no task profile), refused before it is recorded.
        else if (error instanceof TaskProfileError) refuseTaskProfile(res, error);
        else json(res, 500, { error: 'intake_failed', detail: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (path === '/api/dispatch/creation-continuation' && req.method === 'POST') {
      if (!authed(req, res)) return true;
      const body = await readBody(req);
      if (Object.keys(body).some((key) => key !== 'job_id' && key !== 'request_id')) {
        json(res, 400, { error: 'bad_request', detail: 'creation continuation accepts only job_id and request_id' });
        return true;
      }
      let result: CreationContinuationRequestResult;
      try {
        result = await options.dispatch.requestCreationContinuation({
          jobId: strField(body, 'job_id'), requestId: strField(body, 'request_id'),
        });
      } catch (error) {
        if (error instanceof RecordNotFound) {
          json(res, 404, { error: 'not_found', detail: error.message });
          return true;
        }
        if (error instanceof CreationContinuationConflictError) {
          json(res, 409, { error: 'creation_continuation_conflict', detail: error.message });
          return true;
        }
        throw error;
      }
      if (result.readback.state === 'refused' || result.readback.state === 'custody-unknown') {
        json(res, 409, { error: result.readback.state === 'refused' ? 'creation_continuation_refused' : 'creation_continuation_unknown', readback: result.readback });
      } else {
        json(res, result.created ? 202 : 200, { readback: result.readback });
      }
      return true;
    }
    if (path === '/api/dispatch/creation-continuation' && req.method === 'GET') {
      if (!authed(req, res)) return true;
      const query = new URL(req.url ?? path, 'http://localhost').searchParams;
      const allowed = new Set(['job_id', 'request_id']);
      for (const key of query.keys()) {
        if (!allowed.has(key) || query.getAll(key).length !== 1) {
          json(res, 400, { error: 'bad_request', detail: 'GET creation continuation requires one job_id and request_id only' });
          return true;
        }
      }
      const jobIds = query.getAll('job_id');
      const requestIds = query.getAll('request_id');
      if (jobIds.length !== 1 || requestIds.length !== 1 || !jobIds[0] || !requestIds[0]) {
        json(res, 400, { error: 'bad_request', detail: 'GET creation continuation requires job_id and request_id' });
        return true;
      }
      try {
        requireSafeRecordId(jobIds[0], 'job id');
        requireSafeRecordId(requestIds[0], 'request id');
      } catch (error) {
        json(res, 400, { error: 'bad_request', detail: error instanceof Error ? error.message : String(error) });
        return true;
      }
      const readback = options.dispatch.getCreationContinuationReadback(jobIds[0], requestIds[0]);
      if (readback === null) {
        json(res, 404, { error: 'not_found', detail: `creation continuation ${requestIds[0]} for job ${jobIds[0]} not found` });
      } else {
        json(res, 200, { readback });
      }
      return true;
    }
    // Nefario, the pre-dispatch briefing review (GH-505). Commission, lens
    // result and Gru's recorded push-back live here; every refusal is a named
    // `{ error, detail }` with the status that says what to fix.
    if (path === '/api/briefing-review' || path.startsWith('/api/briefing-review/')) {
      if (!authed(req, res)) return true;
      const briefingReview = options.briefingReview;
      if (briefingReview === undefined) {
        json(res, 503, {
          error: 'briefing_review_not_hosted',
          detail: 'the briefing review is not hosted on this service',
        });
        return true;
      }
      try {
        const readReviewBody = async (): Promise<Record<string, unknown>> => {
          try {
            return await readBody(req, false);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new BriefingReviewError(
              'briefing_review_invalid_request',
              message,
              message.includes('exceeds 512 KiB') ? 413 : 400,
            );
          }
        };
        if (req.method === 'POST' && path === '/api/briefing-review') {
          const outcome = await briefingReview.commission(await readReviewBody());
          json(res, outcome.status, outcome.body);
          return true;
        }
        if (req.method === 'POST' && path === '/api/briefing-review/result') {
          json(res, 200, briefingReview.submitResult(await readReviewBody()));
          return true;
        }
        if (req.method === 'POST' && path === '/api/briefing-review/pushback') {
          json(res, 200, briefingReview.pushback(await readReviewBody()));
          return true;
        }
        json(res, 404, { error: 'briefing_review_not_found', detail: 'unsupported briefing-review route' });
      } catch (error) {
        if (error instanceof BriefingReviewError) {
          if (error.status === 413) {
            res.setHeader('connection', 'close');
            res.once('finish', () => req.socket.destroySoon());
          }
          json(res, error.status, { error: error.code, detail: error.message });
          return true;
        }
        const detail = error instanceof Error ? error.message : String(error);
        log('error', 'briefing review handler failed', { path, error: detail });
        json(res, 500, { error: 'briefing_review_failed', detail });
      }
      return true;
    }
    if (req.method === 'POST' && path === '/api/dispatch') {
      const who = caller(req, res, path);
      if (who === null) return true;
      const body = await readBody(req);
      // #678: a job token commissions reviews of its own job, and nothing else.
      if (who.kind === 'job') {
        const refusal = jobTokenDispatchRefusal(body, who.jobId, (id) => {
          const job = options.ledger.getJob(id);
          return job === null ? undefined : job.parentJobId;
        });
        if (refusal !== null) return refuseJobScope(res, who.jobId, path, refusal);
      }
      // #678: a review request answered at acceptance. The same request again
      // reads back the one already made and starts no second reviewer.
      let reviewRequest: { readonly requestId: string; readonly payloadSha256: string } | undefined;
      if (Object.hasOwn(body, 'request_id')) {
        const requestId = body['request_id'];
        if (typeof requestId !== 'string' || requestId.trim() === '') {
          json(res, 400, { error: 'bad_request', detail: 'request_id must be a non-empty string when present' });
          return true;
        }
        if (body['deliverable'] !== 'review') {
          json(res, 400, { error: 'bad_request', detail: 'request_id applies to a review dispatch (deliverable "review") only' });
          return true;
        }
        requireSafeRecordId(requestId, 'request_id');
        reviewRequest = { requestId, payloadSha256: reviewRequestPayloadSha256(body) };
        const answer = reviewRequestReplay(strField(body, 'job_id'), requestId, reviewRequest.payloadSha256, who);
        if (answer !== null) {
          json(res, answer.status, answer.body);
          return true;
        }
      }
      // Optional-field idiom (target_ref and friends): an absent, null, or
      // blank display_name means "no authored name" — the job falls back
      // to its title. A real name is bounded here AND at the ledger write.
      const displayName = optStrField(body, 'display_name')?.trim();
      if (displayName !== undefined && displayName.length > JOB_DISPLAY_NAME_MAX_LENGTH) {
        throw new Error(`display_name exceeds ${JOB_DISPLAY_NAME_MAX_LENGTH} characters`);
      }
      const deliverable = deliverableField(body);
      const completionHandoff = completionHandoffField(body);
      const profile = profileField(body);
      if ('invalid' in profile) {
        json(res, 400, { error: 'bad_request', detail: profile.invalid });
        return true;
      }
      // Issue #220 report-job closure: the commissioner (the disposition
      // debtor — explicit field, else the request's `by`, else `gru`) and
      // the review target (PR url + reviewed head). A present-but-malformed
      // field is a 400, never a silent drop (same idiom as display_name).
      const commissioner = optStrFieldStrict(body, 'commissioner');
      const by = optStrField(body, 'by');
      const targetRef = optStrFieldStrict(body, 'target_ref');
      const targetSha = optStrFieldStrict(body, 'target_sha');
      // Job family: a minion commissioning a specialist (megaminion) names
      // its own job id so the board nests the child under that heist. The
      // ledger refuses an unknown, cross-repo, self, or grandchild parent.
      const parentJobId = parentJobIdField(body);
      const targetBase = optStrFieldStrict(body, 'target_base');
      const requiredInputs = optRequiredInputs(body);
      const sourcePackage = optSourcePackage(body);
      // Issue #316: blind-review input isolation fields. Present-but-
      // malformed is a named refusal, never a silent drop.
      const reviewRole = optStrFieldStrict(body, 'review_role');
      const parentContractSha256 = optStrFieldStrict(body, 'parent_contract_sha256');
      let preBootstrapPatch: PreBootstrapPatchReference | undefined;
      // #640: the optional correction this dispatch carries. A malformed one
      // is refused before the gate, a job row or any other write.
      let correction: DispatchCorrection | undefined;
      try {
        correction = Object.hasOwn(body, 'correction') ? parseDispatchCorrection(body['correction'], 'correction') : undefined;
      } catch (error) {
        if (!(error instanceof CorrectionRefusedError)) throw error;
        log('warn', 'dispatch correction refused', { code: error.code, detail: error.message });
        refuseCorrection(res, error);
        return true;
      }
      // GH-505: optional briefing-review provenance. A present-but-malformed
      // block is a named 400; the gate then runs BEFORE any job row, worktree
      // or spawn, so a refusal creates nothing.
      let provenance: BriefingReviewProvenance | null;
      try {
        provenance = options.briefingReview?.admitDispatch({
          jobId: strField(body, 'job_id'),
          repoPath: strField(body, 'repo_path'),
          title: strField(body, 'title'),
          briefing: strField(body, 'briefing'),
          requested: parseBriefingReviewBlock(body['briefing_review']),
        }) ?? null;
      } catch (error) {
        if (error instanceof BriefingReviewError) {
          log('warn', 'briefing review refused dispatch', { code: error.code, detail: error.message });
          json(res, error.status, { error: error.code, detail: error.message });
          return true;
        }
        throw error;
      }
      let outcome: Awaited<ReturnType<DispatchService['dispatch']>> | null = null;
      // #799: whether a failure below left a job this call created.
      const jobExistedBefore = typeof body['job_id'] === 'string' && options.ledger.getJob(body['job_id']) !== null;
      let accepted = false;
      let markAccepted: () => void = () => {};
      const acceptance = new Promise<null>((resolveAcceptance) => { markAccepted = () => resolveAcceptance(null); });
      try {
        preBootstrapPatch = Object.hasOwn(body, 'prebootstrap_patch') ? parsePreBootstrapPatchReference(body['prebootstrap_patch']) : undefined;
        const inputPackage = Object.hasOwn(body, 'input_package') ? parseBlindInputPackage(body['input_package']) : undefined;
        // #636: a review round after the first (its delta and prior findings).
        const reviewDelta = Object.hasOwn(body, 'review_delta') ? parseReviewDelta(body['review_delta']) : undefined;
        // #703: the review of its lens this one replaces, and why.
        const replacesReview = Object.hasOwn(body, 'replaces_review') ? parseReviewReplacement(body['replaces_review']) : undefined;
        const run = options.dispatch.dispatch({
          jobId: strField(body, 'job_id'),
          repoPath: strField(body, 'repo_path'),
          title: strField(body, 'title'),
          ...(displayName !== undefined ? { displayName } : {}),
          ...(deliverable !== undefined ? { deliverable } : {}),
          // A PR lane ignores the by-derived debtor, so it never makes a
          // patched lane look like report metadata; an explicit one still does.
          ...(commissioner !== undefined ? { commissioner } : by !== undefined && preBootstrapPatch === undefined ? { commissioner: by } : {}),
          ...(targetRef !== undefined ? { targetRef } : {}),
          ...(targetSha !== undefined ? { targetSha } : {}),
          ...(targetBase !== undefined ? { targetBase } : {}),
          ...(requiredInputs !== undefined ? { requiredInputs } : {}),
          ...(sourcePackage !== undefined ? { sourcePackage } : {}),
          ...(reviewDelta !== undefined ? { reviewDelta } : {}),
          ...(replacesReview !== undefined ? { replacesReview } : {}),
          ...(parentJobId !== undefined ? { parentJobId } : {}),
          briefing: strField(body, 'briefing'),
          ...(completionHandoff !== undefined ? { completionHandoff } : {}),
          ...(reviewRole !== undefined ? { reviewRole } : {}),
          ...(inputPackage !== undefined ? { inputPackage } : {}),
          ...(parentContractSha256 !== undefined ? { parentContractSha256 } : {}),
          ...(preBootstrapPatch !== undefined ? { preBootstrapPatch } : {}),
          ...(provenance !== null ? { briefingReview: provenance } : {}),
          ...(correction !== undefined ? { correction } : {}),
          ...(profile.profile !== undefined ? { profile: profile.profile } : {}),
          ...(reviewRequest !== undefined
            ? { reviewRequest: { ...reviewRequest, accepted: () => { accepted = true; markAccepted(); } } }
            : {}),
        });
        if (reviewRequest === undefined) {
          outcome = await run;
        } else {
          // #678: answer once the request is on the record. Its lane, worker
          // slot and spawn continue in the background; a failure there blocks
          // the job with a note, which the readback reports.
          outcome = await Promise.race([run, acceptance]);
          const request = reviewRequest;
          run.then(
            (settledOutcome) => track(settledOutcome.settled),
            (error: unknown) => {
              if (accepted) {
                log('warn', 'review request failed after acceptance', {
                  job: strField(body, 'job_id'), request: request.requestId,
                  error: redactCreationTokens(error instanceof Error ? error.message : String(error)),
                });
              }
            },
          );
        }
      } catch (error) {
        // #678: once this call recorded the request, a failure after that —
        // a synchronous one, or one before acceptance — is answered with the
        // readback that says so, never an error for a job that exists.
        const ownRecord = reviewRequest !== undefined && !accepted
          && !(error instanceof JobExistsError || error instanceof ReviewRequestConflictError)
          && options.ledger.getJobReviewRequest(strField(body, 'job_id'))?.requestId === reviewRequest.requestId
          && options.ledger.getJobReviewRequest(strField(body, 'job_id'))?.payloadSha256 === reviewRequest.payloadSha256;
        if (reviewRequest !== undefined && (accepted || ownRecord)) {
          const jobId = strField(body, 'job_id');
          log('warn', 'review request failed after acceptance', {
            job: jobId, request: reviewRequest.requestId,
            error: redactCreationTokens(error instanceof Error ? error.message : String(error)),
          });
          json(res, 202, { readback: reviewRequestPath(jobId), ...recordedReviewRequest(jobId, reviewRequest.requestId) });
          return true;
        }
        // #678: the same request made twice at once — the other call created
        // the job; answer with its record (or the named conflict).
        if (reviewRequest !== undefined && !accepted && (error instanceof JobExistsError || error instanceof ReviewRequestConflictError)) {
          const answer = reviewRequestReplay(strField(body, 'job_id'), reviewRequest.requestId, reviewRequest.payloadSha256, who);
          json(res, answer?.status ?? 409, answer?.body ?? {
            error: 'review_request_conflict', job_id: strField(body, 'job_id'), request_id: reviewRequest.requestId,
            // Fixed text: the error's own message names the job holding the request id.
            detail: 'this job id or request id is already taken by another review; read it back or take a new request id',
            retry_authorized: false,
          });
          return true;
        }
        if (error instanceof CorrectionRefusedError) {
          log('warn', 'dispatch correction refused', { code: error.code, detail: error.message });
          refuseCorrection(res, error);
          return true;
        }
        if (error instanceof TaskProfileError) {
          const jobId = typeof body['job_id'] === 'string' ? body['job_id'] : null;
          // A profile that failed at spawn, after this call created the job:
          // the job exists, blocked with a note. Say so; never "refused".
          const created = jobId === null || jobExistedBefore ? null : options.ledger.getJob(jobId);
          if (created !== null) {
            log('warn', 'dispatch task profile failed after job admission', { job: jobId, profile: error.profile, detail: error.message });
            json(res, 409, {
              error: 'task_profile_dispatch_failed', job_id: created.id, job_status: created.status,
              detail: `job "${created.id}" was created and is ${created.status}: ${error.message}`,
              profile: error.profile, retry_authorized: false,
            });
            return true;
          }
          log('warn', 'dispatch task profile refused', { job: jobId, profile: error.profile, detail: error.message });
          refuseTaskProfile(res, error);
          return true;
        }
        // Issue #317: the selected source cannot provide the named review
        // inputs. No job, lane or reviewer exists; this is a refusal, not a
        // report, and grants no automatic retry.
        if (error instanceof PreBootstrapPatchError) {
          if (error.code === 'dispatch_failed') {
            const jobId = typeof body['job_id'] === 'string' ? body['job_id'] : null;
            log('warn', 'prebootstrap dependency patch dispatch failed after job admission', { job: jobId, code: error.code, detail: error.message });
            json(res, 409, {
              error: 'prebootstrap_patch_dispatch_failed',
              code: error.code,
              ...(jobId !== null ? { job_id: jobId, readback: `/api/dispatch/jobs/${encodeURIComponent(jobId)}/prebootstrap-patch` } : {}),
              detail: error.message,
              retry_authorized: false,
            });
            return true;
          }
          log('warn', 'prebootstrap dependency patch refused dispatch', { code: error.code, detail: error.message });
          json(res, error.code === 'request_invalid' ? 400 : 422, {
            error: 'prebootstrap_patch_refused',
            code: error.code,
            detail: error.message,
            retry_authorized: false,
          });
          return true;
        }
        // #636: a malformed or unusable review_delta, named before any job.
        if (error instanceof ReviewDeltaError) {
          json(res, 400, { error: 'review_delta_invalid', detail: error.message, retry_authorized: false });
          return true;
        }
        // #703: a replaces_review that is malformed or names a review this one cannot replace.
        if (error instanceof ReviewReplacementError) {
          json(res, 400, { error: 'review_replacement_invalid', detail: error.message, retry_authorized: false });
          return true;
        }
        // #703: a first round on a head whose standing checks last failed.
        if (error instanceof ReviewHeadFailingError) {
          json(res, 409, {
            error: 'review_head_failing',
            detail: error.message,
            target_sha: error.targetSha,
            merge_base_sha: error.mergeBaseSha,
            scopes: error.failures.map((failure) => ({
              scope: failure.scope, run_id: failure.runId, exit_code: failure.exitCode, timed_out: failure.timedOut,
            })),
            retry_authorized: false,
          });
          return true;
        }
        // The embedding wired no review-source preflight: nothing that names
        // a review's source can be proven here, so it is refused, not a 500.
        if (error instanceof ReviewSourceUnwiredError) {
          json(res, 503, { error: 'review_source_unwired', detail: error.message, retry_authorized: false });
          return true;
        }
        // Issue #635: the reviewed PR's body claims evidence the target
        // lacks. Named, before any job row; the commissioner corrects the
        // body (or opts out with the marker) and dispatches again.
        if (error instanceof PrEvidenceRefusedError) {
          log('warn', 'PR-body evidence refused review dispatch', { checks: error.checks });
          json(res, 422, {
            error: 'review_evidence_refused',
            detail: error.message,
            checks: error.checks,
            findings: error.findings,
            opt_out: PR_EVIDENCE_OPT_OUT,
            retry_authorized: false,
          });
          return true;
        }
        if (error instanceof ReviewSourceUnavailableError) {
          log('warn', 'review source preflight refused dispatch', { problems: error.problems });
          json(res, 422, {
            error: 'review_source_unavailable',
            detail: error.message,
            problems: error.problems,
            retry_authorized: false,
          });
          return true;
        }
        // Issue #316: named refusal BEFORE any reviewer spawned: the
        // correction path is part of the answer, and the violations never
        // carry private text.
        if (error instanceof BlindInputRefusal) {
          json(res, error.status, {
            error: error.code,
            detail: error.message,
            correction: error.correction,
            violations: error.violations,
            ...error.details,
          });
          return true;
        }
        throw error;
      }
      if (reviewRequest !== undefined) {
        const jobId = strField(body, 'job_id');
        if (!accepted) throw new Error(`review request "${reviewRequest.requestId}" of job "${jobId}" settled without being accepted`);
        json(res, 202, { readback: reviewRequestPath(jobId), ...recordedReviewRequest(jobId, reviewRequest.requestId) });
        return true;
      }
      if (outcome === null) throw new Error('dispatch returned no outcome');
      // The minion's turn runs in the background; the board carries the
      // lifecycle. Track it so dispose() never orphans a live lane.
      track(outcome.settled);
      json(res, 202, {
        job_id: outcome.job.id,
        status: outcome.job.status,
        worktree: outcome.worktree.path,
        branch: outcome.worktree.branch,
        agent_id: outcome.agentId,
        ...(outcome.taskProfile === undefined ? {} : { task_profile: taskProfileEventPayload(outcome.taskProfile) }),
      });
      return true;
    }
    if (req.method === 'POST' && path.startsWith('/api/jobs/') && path.endsWith('/disposition')) {
      const who = caller(req, res, path);
      if (who === null) return true;
      // Issue #220: the commissioner settles a delivered report. The whole
      // action rides one ledger transaction (disposition event + typed
      // settlement + delivered → done), so a crash can never leave the
      // obligation settled with the lane still owing, or the reverse.
      const jobId = decodeURIComponent(path.slice('/api/jobs/'.length, -'/disposition'.length));
      if (jobId === '') {
        json(res, 400, { error: 'bad_request', detail: 'job id path segment is required' });
        return true;
      }
      const body = await readBody(req);
      const note = optStrField(body, 'note');
      const directiveJobId = optStrField(body, 'directive_job_id');
      let by = optStrField(body, 'by');
      // #678: a job token settles only a report its own job commissioned,
      // acts for that job alone, and routes the findings to that job —
      // checked before anything else about the request.
      if (who.kind === 'job') {
        if (!commissionedBy(who, jobId)) {
          return refuseJobScope(res, who.jobId, path, `job "${jobId}" is not a report job "${who.jobId}" commissioned`);
        }
        if (by !== undefined && by !== who.jobId) {
          return refuseJobScope(res, who.jobId, path, `a job token settles as its own job: by must be "${who.jobId}" when given, got ${JSON.stringify(by)}`);
        }
        if (directiveJobId !== undefined && directiveJobId !== who.jobId) {
          return refuseJobScope(res, who.jobId, path, `a job token routes findings to its own job: directive_job_id must be "${who.jobId}", got ${JSON.stringify(directiveJobId)}`);
        }
        by = who.jobId;
      }
      const rawOutcome = body['outcome'];
      if (typeof rawOutcome !== 'string' || !isReportDispositionOutcome(rawOutcome)) {
        json(res, 400, {
          error: 'bad_request',
          detail: `outcome must be one of acted|dismissed|superseded (got ${JSON.stringify(rawOutcome ?? null)})`,
        });
        return true;
      }
      try {
        const settled = options.ledger.settleReportDisposition({
          jobId,
          outcome: rawOutcome,
          ...(note !== undefined ? { note } : {}),
          ...(directiveJobId !== undefined ? { directiveJobId } : {}),
          ...(by !== undefined ? { by } : {}),
        });
        json(res, 200, {
          job_id: settled.job.id,
          status: settled.job.status,
          obligation_id: settled.obligation.id,
          obligation_state: settled.obligation.state,
          outcome: rawOutcome,
        });
      } catch (error) {
        if (error instanceof RecordNotFound) {
          json(res, 404, { error: 'not_found', detail: String(error.message) });
          return true;
        }
        throw error;
      }
      return true;
    }
    if (req.method === 'POST' && path === '/api/dispatch/pr') {
      if (!authed(req, res)) return true;
      const body = await readBody(req);
      const by = byField(body);
      const jobId = strField(body, 'job_id');
      // Firing-rule provenance (issue #243): the delivered-pr-register rule
      // fires here when Silas registers the one PR the lane actually has.
      const prRuleId = parseSilasRouteRuleId('pr', strictOptStrField(body, 'rule_id')) ?? undefined;
      if (prRuleId !== undefined && by !== 'silas') {
        throw new Error(`rule_id "${prRuleId}" fires only on a silas request`);
      }
      const job = options.dispatch.recordPr(jobId, strField(body, 'url'));
      if (by === 'silas') {
        options.ledger.appendCustomEvent({
          kind: 'silas.pr-registered',
          jobId,
          payload: {
            url: job.prUrl,
            ...(prRuleId === undefined ? {} : { rule_id: prRuleId }),
          },
        });
      }
      // The flow API answers with the whole job record.
      json(res, 200, options.ledger.requireJobWithBriefing(job.id));
      return true;
    }
    // Issue #161: tracked child workers. The admission surface carries the
    // parent agent id, job id, purpose, bounded task authority and a
    // caller-supplied idempotency key; GC validates parent linkage before
    // admission and answers named refusal preconditions. A replay with the
    // same key returns the existing child (never a second worker).
    if (req.method === 'POST' && path === '/api/dispatch/child') {
      if (!authed(req, res)) return true;
      const service = options.childWorkers;
      if (service === undefined) {
        json(res, 503, {
          error: 'child_workers_not_hosted',
          detail: 'the tracked child-worker subsystem is not wired on this service',
        });
        return true;
      }
      const body = await readBody(req);
      // Raw (non-coerced) values reach the service's validator so EVERY
      // refusal names the failed field/precondition — a missing field is
      // `invalid_request` with the field name, never a generic parse fault.
      const rawField = (field: string): string =>
        typeof body[field] === 'string' ? (body[field] as string) : '';
      try {
        const admission = service.request({
          parentAgentId: rawField('parent_agent_id'),
          jobId: rawField('job_id'),
          purpose: rawField('purpose'),
          authority: rawField('authority'),
          task: rawField('task'),
          idempotencyKey: rawField('idempotency_key'),
          ...(optStrField(body, 'label') !== undefined ? { label: optStrField(body, 'label') } : {}),
        });
        json(res, admission.idempotent ? 200 : 202, {
          child: childView(admission.record),
          idempotent: admission.idempotent,
        });
      } catch (error) {
        const refusal = childRefusalStatus(error);
        if (refusal === null) throw error;
        json(res, refusal.status, { error: refusal.code, detail: refusal.detail });
      }
      return true;
    }
    if (req.method === 'POST' && path === '/api/dispatch/review') {
      if (!authed(req, res)) return true;
      const body = await readBody(req);
      const by = byField(body);
      const force = optBoolField(body, 'force');
      const ruleField = strictOptStrField(body, 'rule_id');
      // The route validator answers `null` for an absent rule; the rest of
      // this handler keys on `undefined` (an absent field never mints a
      // `rule_id: null` on the deferral receipt).
      const ruleId = parseSilasRouteRuleId('review', ruleField) ?? undefined;
      const sourceRoundId = strictOptStrField(body, 'source_round_id');
      const requestedTargetRef = optStrField(body, 'target_ref');
      const evidenceRefs = optEvidenceField(body);
      if (ruleId !== undefined && by !== 'silas') {
        throw new Error(`rule_id "${ruleId}" fires only on a silas request`);
      }
      if (sourceRoundId !== undefined && ruleId === undefined) {
        throw new Error('source_round_id must be paired with a rule_id');
      }
      if (ruleId === 'clean-abort-service-restart' && sourceRoundId === undefined) {
        throw new Error('rule_id "clean-abort-service-restart" consumes a round — source_round_id is required');
      }
      if (ruleId === 'pr-review-trigger' && sourceRoundId !== undefined) {
        throw new Error('rule_id "pr-review-trigger" is a first/re-review request — it carries no source round');
      }
      const jobId = strField(body, 'job_id');
      // The clean-abort re-arm freezes EXACTLY the proved delivered head:
      // an explicit target_ref must name that sha, and its absence binds it
      // (never a live PR head that may have moved since the delivery).
      let boundTargetRef = requestedTargetRef;
      if (sourceRoundId !== undefined) {
        if (force === true) throw new Error('mechanical clean-abort re-arm cannot force past the branch-idle guard');
        const round = options.ledger.getRound(sourceRoundId);
        const proof = options.ledger.latestRoundEvent(sourceRoundId, 'round.perkins-incomplete');
        const reason = typeof proof?.payload === 'object' && proof.payload !== null
          ? (proof.payload as { reason?: unknown }).reason : null;
        const newestRound = options.ledger.listRounds(jobId).at(-1);
        const delivered = options.ledger.latestCandidateDelivery(jobId);
        const sha = delivered === null ? null : deliveredTargetSha(delivered);
        if (round?.jobId !== jobId || round.status !== 'aborted' ||
            newestRound?.id !== sourceRoundId || sha === null || sha !== round.targetRef ||
            (reason !== 'service_restart' && reason !== 'service_restart_missing_review_lane')) {
          throw new Error('source round is not the latest clean service-restart abort on the unchanged delivered head');
        }
        // Owner rule 3: a round superseded by an approved change (even one a
        // restart interrupted mid-supersession) reviewed an obsolete
        // candidate — it is never re-armed.
        if (options.ledger.latestRoundEvent(sourceRoundId, 'round.superseded') !== null) {
          throw new Error(`source round ${sourceRoundId} was superseded by an approved change — it is never re-armed`);
        }
        // An irreversible provider write is not undone by a restart: while a
        // durable publication attempt has no conclusive outcome, re-arming a
        // new publication on the same head could duplicate an unrecorded
        // formal review. Reconcile it first (recovery does; the guard reports
        // only evidence, never a fabricated result).
        const pendingPublication = pendingPublicationAttempt(options.ledger, sourceRoundId);
        if (pendingPublication !== null) {
          throw new Error(`clean-abort re-arm refused: ${pendingPublication.detail}`);
        }
        if (requestedTargetRef !== undefined && requestedTargetRef !== sha) {
          throw new Error('clean-abort re-arm target_ref must be the proved delivered head sha');
        }
        boundTargetRef = sha;
        const latest = options.ledger.latestJobEvent(jobId, 'silas.review-triggered');
        if (latest !== null && typeof latest.payload === 'object' && latest.payload !== null &&
            (latest.payload as { source_round_id?: unknown }).source_round_id === sourceRoundId) {
          throw new Error(`clean-abort round ${sourceRoundId} was already re-armed`);
        }
      }
      const rawClaimedFixed = body['claimed_fixed_priors'];
      let claimedFixedPriors: number[] | undefined;
      if (rawClaimedFixed !== undefined) {
        if (!Array.isArray(rawClaimedFixed) || rawClaimedFixed.length > 500 ||
            rawClaimedFixed.some((value) => !Number.isSafeInteger(value) || (value as number) < 0)) {
          throw new Error('claimed_fixed_priors must be an array of at most 500 non-negative integer prior indexes');
        }
        claimedFixedPriors = rawClaimedFixed as number[];
      }
      const input = {
        jobId,
        ...(boundTargetRef !== undefined ? { targetRef: boundTargetRef } : {}),
        // The freeze boundary re-proves this delivered head; a newer
        // delivery during the awaited setup refuses the stale re-arm.
        ...(sourceRoundId !== undefined && boundTargetRef !== undefined ? { boundDeliveredSha: boundTargetRef } : {}),
        ...(optStrArray(body, 'lenses') !== undefined ? { lenses: optStrArray(body, 'lenses') } : {}),
        ...(optBoolField(body, 'no_spec') !== undefined ? { noSpec: optBoolField(body, 'no_spec') } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(evidenceRefs !== undefined ? { evidence: evidenceRefs } : {}),
        ...(claimedFixedPriors !== undefined ? { claimedFixedPriors } : {}),
        ...(by === 'minion' ? { handoff: true } : {}),
      };
      // The fallback gate can append a terminal phase BEFORE this handler
      // records its request receipt (a synchronous diff failure inside
      // beginFallbackGate reaches `blocked` before returning). Baseline the
      // job's fallback trail so a failure that belongs to THIS request is
      // recognized by its post-baseline phase, never by event order against
      // a receipt that does not exist yet.
      const fallbackBaselineSeq = options.ledger.latestJobEvent(jobId, 'job.fallback-review')?.seq ?? 0;
      let outcome: Awaited<ReturnType<WaveRunner['requestReview']>>;
      try {
        outcome = await options.wave.requestReview(input);
      } catch (error) {
        if (error instanceof BranchBusyError) {
          const refusal = error.refusal();
          if (by === 'silas') {
            // The deferred-arm note: Silas retries on the next sweep once
            // the busy lane delivers; the ledger keeps the deferral trail.
            // gate=freeze-r1 is the standing gate's firing receipt (issue
            // #117, g21): the fence refused this arm, so the deferral
            // PROVES the gate fired — alongside the deferred arm's own
            // trigger provenance when it carried one.
            options.ledger.appendCustomEvent({
              kind: 'silas.review-deferred',
              jobId: input.jobId,
              payload: {
                target_branch: error.targetBranch,
                phase: error.phase,
                gate: 'freeze-r1',
                ...(ruleId !== undefined ? { rule_id: ruleId, source_round_id: sourceRoundId } : {}),
                blockers: refusal.blockers,
                hint: refusal.hint,
              },
            });
          }
          json(res, 409, refusal);
          return true;
        }
        throw error;
      }
      if (by === 'silas') {
        // The consuming source-round receipt is ONLY an armed Perkins round.
        // Fallback/queued routes answer no round, so the clean-abort re-arm
        // stays eligible (g24); their trigger still retires the generic
        // review-overdue row because the route owns the lane. A fallback
        // that never engaged or already terminated this request engages
        // nothing at all: record a non-consuming deferral instead.
        const armed = outcome.route === 'perkins';
        const latestFallback = options.ledger.latestJobEvent(input.jobId, 'job.fallback-review');
        const fallbackPhase = latestFallback !== null && typeof latestFallback.payload === 'object' && latestFallback.payload !== null
          ? (latestFallback.payload as { phase?: unknown }).phase : undefined;
        const fallbackFailedNow = latestFallback !== null && latestFallback.seq > fallbackBaselineSeq &&
          (fallbackPhase === 'unavailable' || fallbackPhase === 'blocked' || fallbackPhase === 'aborted');
        if (outcome.route === 'bmad-review-fallback' && (!outcome.skillInstalled || fallbackFailedNow)) {
          options.ledger.appendCustomEvent({
            kind: 'silas.review-deferred',
            jobId: input.jobId,
            payload: {
              reason: outcome.skillInstalled ? 'fallback_failed' : 'fallback_unavailable',
              ...(ruleId !== undefined ? { rule_id: ruleId, source_round_id: sourceRoundId } : {}),
              note: outcome.note,
            },
          });
        } else {
          options.ledger.appendCustomEvent({
            kind: 'silas.review-triggered',
            jobId: input.jobId,
            payload: {
              route: outcome.route,
              ...(armed && ruleId !== undefined ? { rule_id: ruleId, source_round_id: sourceRoundId } : {}),
              ...(outcome.route === 'perkins' ? { round_id: outcome.round.id } : {}),
              // Issue #243 F-H5: the frozen head the round actually armed on,
              // so #214 can match a predicted bound head to the real target.
              ...(outcome.route === 'perkins' ? { target_ref: outcome.round.targetRef } : {}),
            },
          });
        }
      }
      if (outcome.route === 'queued') {
        track(outcome.run);
        json(res, 202, { route: 'queued', job_id: outcome.jobId, request_seq: outcome.requestSeq,
          status: 'awaiting minion delivery before review admission' });
        return true;
      }
      if (outcome.route !== 'perkins') {
        // bmad-review fallback gate: findings, triage, and fix directives run
        // in the background; the response names the failed pre-flight legs.
        track(outcome.run);
        json(res, 202, {
          route: outcome.route,
          ...(ruleId !== undefined ? { rule_id: ruleId, source_round_id: sourceRoundId } : {}),
          clear_to_merge: outcome.clearToMerge,
          skill_installed: outcome.skillInstalled,
          failed_legs: outcome.failedLegs.map((leg) => ({ leg: leg.leg, detail: leg.detail, remediation: leg.remediation })),
          note: outcome.note,
        });
        return true;
      }
      track(outcome.run);
      json(res, 202, {
        route: 'perkins',
        round_id: outcome.round.id,
        ...(ruleId !== undefined ? { rule_id: ruleId, source_round_id: sourceRoundId } : {}),
        status: outcome.round.status,
        lenses: outcome.round.lenses.map((chip) => chip.lens),
      });
      return true;
    }
    if (req.method === 'POST' && path === '/api/pipeline/enqueue') {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      const body = await readBody(req);
      const priorityField = body['priority'];
      if (priorityField !== undefined && typeof priorityField !== 'number') {
        throw new Error('priority must be a number');
      }
      const scopes = optStrArray(body, 'exclusive_scopes');
      const profile = profileField(body);
      if ('invalid' in profile) {
        json(res, 400, { error: 'bad_request', detail: profile.invalid });
        return true;
      }
      let receipt: ReturnType<PipelineService['enqueue']>;
      try {
        receipt = pipeline.enqueue({
          id: strField(body, 'id'),
          ...(optStrField(body, 'request_id') !== undefined ? { requestId: optStrField(body, 'request_id') } : {}),
          repoPath: strField(body, 'repo_path'),
          title: strField(body, 'title'),
          briefing: strField(body, 'briefing'),
          ...(priorityField !== undefined ? { priority: priorityField as number } : {}),
          ...(optPrerequisitesField(body) !== undefined ? { prerequisites: optPrerequisitesField(body) } : {}),
          ...(scopes !== undefined ? { exclusiveScopes: scopes } : {}),
          ...(optStrFieldStrict(body, 'hold_reason') !== undefined ? { holdReason: optStrFieldStrict(body, 'hold_reason') } : {}),
          ...(profile.profile !== undefined ? { profile: profile.profile } : {}),
          by: byField(body) ?? null,
        });
      } catch (error) {
        if (error instanceof PipelineConflictError) {
          json(res, 409, { error: 'conflict', detail: error.message });
          return true;
        }
        if (error instanceof TaskProfileError) {
          log('warn', 'pipeline enqueue task profile refused', { entry: typeof body['id'] === 'string' ? body['id'] : null, profile: error.profile, detail: error.message });
          refuseTaskProfile(res, error);
          return true;
        }
        throw error;
      }
      json(res, receipt.duplicate ? 200 : 201, receipt);
      return true;
    }
    if (req.method === 'GET' && path === '/api/pipeline') {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      json(res, 200, pipeline.view());
      return true;
    }
    const pipelineEntryMatch = /^\/api\/pipeline\/entries\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && pipelineEntryMatch !== null) {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      const id = decodeURIComponent(pipelineEntryMatch[1] ?? '');
      const record = pipeline.entry(id);
      if (record === null) {
        json(res, 404, { error: 'not_found', detail: `no pipeline entry "${id}"` });
        return true;
      }
      const live = pipeline.view().entries.find((row) => row.id === id) ?? null;
      json(res, 200, {
        entry: record,
        correction_history: pipeline.correctionHistory(id),
        live_state: live?.state ?? record.state,
        live_reason: live?.reason ?? (record.state === 'failed' ? record.failureReason : null),
      });
      return true;
    }
    const pipelineCorrectionMatch = /^\/api\/pipeline\/entries\/([^/]+)\/correction$/.exec(path);
    if (req.method === 'POST' && pipelineCorrectionMatch !== null) {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      const id = decodeURIComponent(pipelineCorrectionMatch[1] ?? '');
      const body = await readBody(req);
      // `by` is the call's attribution, as on the other entry mutations; every
      // other field is the correction.
      const { by: _by, ...fields } = body;
      try {
        json(res, 200, pipeline.attachCorrection(id, parseDispatchCorrection(fields, 'the request body'), { by: byField(body) ?? null }));
      } catch (error) {
        if (error instanceof RecordNotFound) {
          json(res, 404, { error: 'not_found', detail: error.message });
          return true;
        }
        if (!(error instanceof CorrectionRefusedError)) throw error;
        log('warn', 'pipeline correction refused', { entry: id, code: error.code, detail: error.message });
        refuseCorrection(res, error);
      }
      return true;
    }
    const pipelineSupersessionMatch = /^\/api\/pipeline\/entries\/([^/]+)\/correction\/supersede$/.exec(path);
    if (req.method === 'POST' && pipelineSupersessionMatch !== null) {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      const id = decodeURIComponent(pipelineSupersessionMatch[1] ?? '');
      const body = await readBody(req);
      try {
        const allowed = new Set(['expected_correction_version', 'expected_hold_witness', 'correction', 'by']);
        const unknown = Object.keys(body).find((key) => !allowed.has(key));
        if (unknown !== undefined) throw new CorrectionRefusedError('correction_invalid', `supersession has an unknown field "${unknown}"`);
        const by = optStrField(body, 'by');
        const expectedCorrectionVersion = optStrField(body, 'expected_correction_version');
        const expectedHoldWitness = optStrField(body, 'expected_hold_witness');
        if (by === undefined || expectedCorrectionVersion === undefined || expectedHoldWitness === undefined) {
          throw new CorrectionRefusedError('correction_invalid', 'supersession requires by, expected_correction_version and expected_hold_witness');
        }
        const correction = parseDispatchCorrection(body['correction'], 'correction');
        json(res, 200, pipeline.supersedeCorrection({ id, by, expectedCorrectionVersion, expectedHoldWitness, correction }));
      } catch (error) {
        if (error instanceof RecordNotFound) {
          json(res, 404, { error: 'not_found', detail: error.message });
          return true;
        }
        if (!(error instanceof CorrectionRefusedError)) throw error;
        log('warn', 'pipeline correction supersession refused', { entry: id, code: error.code, detail: error.message });
        refuseCorrection(res, error);
      }
      return true;
    }
    const pipelineHoldMatch = /^\/api\/pipeline\/entries\/([^/]+)\/(hold|clear-hold|cancel)$/.exec(path);
    if (req.method === 'POST' && pipelineHoldMatch !== null) {
      if (!authed(req, res)) return true;
      const pipeline = pipelineOr503(res);
      if (pipeline === null) return true;
      const id = decodeURIComponent(pipelineHoldMatch[1] ?? '');
      const action = pipelineHoldMatch[2];
      const body = await readBody(req);
      const by = byField(body) ?? null;
      if (action === 'hold') {
        json(res, 200, pipeline.hold(id, strField(body, 'reason'), { by }));
        return true;
      }
      if (action === 'clear-hold') {
        json(res, 200, pipeline.clearHold(id, optStrField(body, 'reason') ?? null, { by }));
        return true;
      }
      json(res, 200, pipeline.cancel(id, strField(body, 'reason'), { by }));
      return true;
    }
    // Issue #161: the parent discovers its children (and their durable
    // results) without correlating external ids: by job, by parent agent,
    // or by one child id.
    const childMatch = /^\/api\/dispatch\/children\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && childMatch !== null) {
      const record = options.ledger.getChildWorker(decodeURIComponent(childMatch[1] ?? ''));
      if (record === null) {
        json(res, 404, { error: 'child_not_found', detail: 'no such tracked child worker' });
        return true;
      }
      if (!authed(req, res)) return true;
      json(res, 200, { child: childView(record) });
      return true;
    }
    const childCancelMatch = /^\/api\/dispatch\/children\/([^/]+)\/cancel$/.exec(path);
    if (req.method === 'POST' && childCancelMatch !== null) {
      if (!configured) {
        json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
        return true;
      }
      const service = options.childWorkers;
      if (service === undefined) {
        json(res, 503, {
          error: 'child_workers_not_hosted',
          detail: 'the tracked child-worker subsystem is not wired on this service',
        });
        return true;
      }
      if (!authed(req, res)) return true;
      const childId = decodeURIComponent(childCancelMatch[1] ?? '');
      const existing = options.ledger.getChildWorker(childId);
      if (existing === null) {
        json(res, 404, { error: 'child_not_found', detail: 'no such tracked child worker' });
        return true;
      }
      const body = await readBody(req);
      const reason = optStrField(body, 'reason') ?? 'cancelled by the owner';
      try {
        const record = await service.cancel(childId, reason);
        json(res, 200, { child: childView(record) });
      } catch (error) {
        const refusal = childRefusalStatus(error);
        if (refusal === null) throw error;
        json(res, refusal.status, { error: refusal.code, detail: refusal.detail });
      }
      return true;
    }
    const jobChildrenMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/children$/.exec(path);
    if (req.method === 'GET' && jobChildrenMatch !== null) {
      // The job-wide list is the OPERATOR view (a parent uses its own
      // /agents/:id/children scope).
      if (!authed(req, res)) return true;
      const jobId = decodeURIComponent(jobChildrenMatch[1] ?? '');
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      json(res, 200, { children: options.ledger.listChildWorkers({ jobId }).map(childView) });
      return true;
    }
    const agentChildrenMatch = /^\/api\/dispatch\/agents\/([^/]+)\/children$/.exec(path);
    if (req.method === 'GET' && agentChildrenMatch !== null) {
      const parentAgentId = decodeURIComponent(agentChildrenMatch[1] ?? '');
      if (options.ledger.getAgent(parentAgentId) === null) {
        json(res, 404, { error: 'agent_not_found', detail: `agent "${parentAgentId}" not found` });
        return true;
      }
      if (!authed(req, res)) return true;
      json(res, 200, {
        children: options.ledger.listChildWorkers({ parentAgentId }).map(childView),
      });
      return true;
    }
    const worktreesMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/worktrees$/.exec(path);
    if (req.method === 'GET' && worktreesMatch !== null) {
      if (!authed(req, res)) return true;
      const rows = options.dispatch.worktreesFor(decodeURIComponent(worktreesMatch[1] ?? ''));
      json(res, 200, { worktrees: rows });
      return true;
    }
    // #678: where one review request stands — accepted, queued, admitted,
    // delivered, stopped or failed — and whether it counts as coverage.
    const reviewRequestMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/review-request$/.exec(path);
    if (req.method === 'GET' && reviewRequestMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(reviewRequestMatch[1] ?? '');
      // #678: a job token reads back only the reviews its own job commissioned.
      if (who.kind === 'job' && !seesReview(who, jobId)) {
        return refuseJobScope(res, who.jobId, path, `job "${jobId}" is not a review job "${who.jobId}" commissioned`);
      }
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      const readback = options.dispatch.reviewRequest(jobId);
      if (readback === null) {
        json(res, 404, { error: 'review_request_not_found', detail: `job "${jobId}" was dispatched without a request_id; read its job instead` });
        return true;
      }
      json(res, 200, readback as unknown as Record<string, unknown>);
      return true;
    }
    // #704: one call that waits for a lane's own reviews and the CI of a head
    // it names, answering as soon as they settle and otherwise at the limit it
    // states. Only the lane's own job token: the instance token is refused.
    const reviewWaitMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/wait$/.exec(path);
    if (req.method === 'POST' && reviewWaitMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(reviewWaitMatch[1] ?? '');
      if (who.kind !== 'job') {
        json(res, 403, {
          error: 'review_wait_job_token_only', job_id: jobId,
          detail: 'This call waits for a lane\'s own reviews and CI: it takes that lane\'s job token ($GRU_JOB_TOKEN), never the instance token.',
        });
        return true;
      }
      if (jobId !== who.jobId) {
        return refuseJobScope(res, who.jobId, path, `a job token waits for its own job only: the path names "${jobId}"`);
      }
      const waits = options.reviewWaits;
      if (waits === undefined) {
        json(res, 503, { error: 'review_wait_not_hosted', detail: 'waiting for reviews and CI is not hosted on this service' });
        return true;
      }
      const invalid = (error: unknown): true => {
        json(res, 400, { error: 'invalid_request', detail: error instanceof Error ? error.message : String(error), correction: REVIEW_WAIT_CORRECTION });
        return true;
      };
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (error) {
        return invalid(error);
      }
      let request: ReturnType<typeof parseReviewWaitRequest>;
      try {
        request = parseReviewWaitRequest(body);
      } catch (error) {
        if (error instanceof ReviewWaitRequestError) return invalid(error);
        throw error;
      }
      for (const reviewJobId of request.reviews) {
        if (!seesReview(who, reviewJobId)) {
          return refuseJobScope(res, who.jobId, path, `job "${reviewJobId}" is not a review job "${who.jobId}" commissioned`);
        }
        if (options.dispatch.reviewRequest(reviewJobId) === null) {
          json(res, 404, {
            error: 'review_request_not_found', job_id: reviewJobId,
            detail: `review "${reviewJobId}" was dispatched without a request_id, so it cannot be waited for; read its job instead`,
          });
          return true;
        }
      }
      if (request.ciSha !== null) {
        const watch = waits.ciWatch(jobId);
        if (!watch.watched) {
          json(res, 409, {
            error: 'ci_not_watched', job_id: jobId, ci_sha: request.ciSha, retry_authorized: false,
            detail: `GC cannot wait for CI on this lane: ${watch.reason}`,
          });
          return true;
        }
      }
      // The caller leaving (its command timed out or was stopped) ends the wait.
      const left = new AbortController();
      res.on('close', () => { if (!res.writableEnded) left.abort(); });
      let answer: Awaited<ReturnType<typeof waits.wait>>;
      try {
        answer = await waits.wait(jobId, request, left.signal);
      } catch (error) {
        if (error instanceof ReviewWaitRequestError) return invalid(error);
        // A record the wait cannot read answers the lane by name, at once.
        const detail = redactCreationTokens(error instanceof Error ? error.message : String(error));
        log('error', 'review wait failed', { job: jobId, error: detail });
        if (!res.writableEnded) {
          json(res, 500, {
            error: 'review_wait_failed', job_id: jobId, retry_authorized: false,
            detail: `GC could not read what this wait names: ${detail}. Report it; do not call the wait again for it.`,
          });
        }
        return true;
      }
      if (answer !== null && !res.writableEnded) json(res, 200, answer);
      return true;
    }
    // Issue #316: blind-review validity. Derived from the admission and the
    // reviewer's observed access — settlement/disposition are not inputs.
    const blindCoverageMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/blind-coverage$/.exec(path);
    if (req.method === 'GET' && blindCoverageMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(blindCoverageMatch[1] ?? '');
      // #678: a job token reads only the coverage of reviews its job commissioned.
      if (who.kind === 'job' && !seesReview(who, jobId)) {
        return refuseJobScope(res, who.jobId, path, `job "${jobId}" is not a review job "${who.jobId}" commissioned`);
      }
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      json(res, 200, options.dispatch.blindCoverage(jobId) as unknown as Record<string, unknown>);
      return true;
    }
    // #703: a job's rounds and reviewer jobs, read from the ledger (an
    // operations read: the instance token only).
    const reviewRoundsMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/review-rounds$/.exec(path);
    if (req.method === 'GET' && reviewRoundsMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(reviewRoundsMatch[1] ?? '');
      // #703: a lane reads its own job's rounds to confirm final-head coverage.
      if (who.kind === 'job' && jobId !== who.jobId) {
        return refuseJobScope(res, who.jobId, path, `a job token reads its own job's review rounds only: the path names "${jobId}"`);
      }
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      json(res, 200, options.dispatch.reviewRounds(jobId) as unknown as Record<string, unknown>);
      return true;
    }
    // Issue #513: the commissioner releases the same-target coverage a
    // delivered blind report holds, so a corrected review can be commissioned.
    // One audited event on the job and nothing else; every refusal is a named
    // answer that writes no event.
    const blindCoverageReleaseMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/blind-coverage\/release$/.exec(path);
    if (req.method === 'POST' && blindCoverageReleaseMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(blindCoverageReleaseMatch[1] ?? '');
      // #678: a job token releases only a report its own job commissioned.
      if (who.kind === 'job' && !commissionedBy(who, jobId)) {
        return refuseJobScope(res, who.jobId, path, `job "${jobId}" is not a report job "${who.jobId}" commissioned`);
      }
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (error) {
        json(res, 400, {
          error: 'invalid_request',
          detail: error instanceof Error ? error.message : String(error),
          correction: 'Send a JSON object {"reason":"<1-500 characters>","by":"gru"}.',
        });
        return true;
      }
      try {
        const released = options.dispatch.releaseBlindCoverage(jobId, {
          reason: body['reason'], by: body['by'], ...(who.kind === 'job' ? { jobTokenOf: who.jobId } : {}),
        });
        json(res, 200, {
          job_id: jobId,
          idempotent: released.idempotent,
          event: { seq: released.event.seq, ts: released.event.ts, kind: released.event.kind, payload: released.event.payload },
          coverage: released.coverage,
        });
      } catch (error) {
        if (error instanceof BlindInputRefusal) {
          json(res, error.status, { error: error.code, detail: error.message, correction: error.correction, ...error.details });
          return true;
        }
        throw error;
      }
      return true;
    }
    // Issue #644: may the review coverage of an earlier head stand for a new
    // one? "Not carried" is an ordinary 200 answer: run the review round.
    const coverageCarryMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/coverage-carry$/.exec(path);
    if (req.method === 'POST' && coverageCarryMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(coverageCarryMatch[1] ?? '');
      // #678: a job token asks about its own job's coverage only.
      if (who.kind === 'job' && jobId !== who.jobId) {
        return refuseJobScope(res, who.jobId, path, `a job token asks about its own job's coverage only: the path names "${jobId}"`);
      }
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      const correction = 'Send a JSON object {"last_reviewed_sha":"<commit id>","target_sha":"<commit id>","base_sha":"<merged base commit id, only for a base merge>"}.';
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (error) {
        json(res, 400, { error: 'invalid_request', detail: error instanceof Error ? error.message : String(error), correction });
        return true;
      }
      try {
        json(res, 200, options.dispatch.coverageCarry(jobId, parseCoverageCarryRequest(body)));
      } catch (error) {
        if (error instanceof CoverageCarryRequestError) {
          json(res, 400, { error: 'invalid_request', detail: error.message, correction });
          return true;
        }
        if (error instanceof CoverageCarryJobError) {
          json(res, 409, { error: error.code, detail: error.message });
          return true;
        }
        throw error;
      }
      return true;
    }
    if (req.method === 'POST' && path === '/api/dispatch/blind-access') {
      if (!authed(req, res)) return true;
      const body = await readBody(req);
      const jobId = strField(body, 'job_id');
      const raw = body['tool_results'];
      if (!Array.isArray(raw) || raw.length === 0) {
        json(res, 400, { error: 'bad_request', detail: 'tool_results must be a non-empty array of {tool_name?, text}' });
        return true;
      }
      const results = raw.map((entry, index) => {
        if (typeof entry !== 'object' || entry === null || typeof (entry as { text?: unknown }).text !== 'string') {
          throw new Error(`tool_results[${index}].text must be a string`);
        }
        const toolName = (entry as { tool_name?: unknown }).tool_name;
        return { index, toolName: typeof toolName === 'string' ? toolName : null, text: (entry as { text: string }).text };
      });
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      json(res, 200, options.dispatch.observeBlindAccess(jobId, results) as unknown as Record<string, unknown>);
      return true;
    }
    const preBootstrapReadbackMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/prebootstrap-patch$/.exec(path);
    if (req.method === 'GET' && preBootstrapReadbackMatch !== null) {
      if (!authed(req, res)) return true;
      const jobId = decodeURIComponent(preBootstrapReadbackMatch[1] ?? '');
      if (options.ledger.getJob(jobId) === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      const eventKinds = [
        'job.prebootstrap-patch-admitted',
        'worktree.prebootstrap-patch-creation-claimed',
        'worktree.prebootstrap-patch-started',
        'worktree.prebootstrap-patch-applied',
        'worktree.prebootstrap-patch-failed',
        'worktree.prebootstrap-setup-started',
        'worktree.prebootstrap-setup-spawned',
        'worktree.prebootstrap-setup-process-settled',
        'worktree.prebootstrap-setup-succeeded',
        'worktree.prebootstrap-setup-failed',
        'worktree.prebootstrap-publication-failed',
        'job.prebootstrap-patch-dispatch-failed',
        'job.minion-spawned',
      ];
      const events = options.ledger.listJobEvents(jobId, { kinds: eventKinds, limit: 10_000, order: 'asc' });
      const allOfKind = (kind: string) => events.filter((event) => event.kind === kind);
      const admitted = allOfKind('job.prebootstrap-patch-admitted');
      const admissionPayload = admitted.at(-1)?.payload;
      const admissionRecord = isRecord(admissionPayload) ? admissionPayload : null;
      const expectedPackageSha = typeof admissionPayload === 'object' && admissionPayload !== null
        ? (admissionPayload as Record<string, unknown>)['package_sha256'] : null;
      const expectedRequestSha = typeof admissionPayload === 'object' && admissionPayload !== null
        ? (admissionPayload as Record<string, unknown>)['request_payload_sha256'] : null;
      const scopedEvents = events.filter((event) => {
        if (event.kind === 'job.prebootstrap-patch-admitted' || event.kind === 'job.minion-spawned') return true;
        if (typeof expectedPackageSha !== 'string' || typeof expectedRequestSha !== 'string') return false;
        const payload = event.payload;
        return isRecord(payload) && payload['package_sha256'] === expectedPackageSha && payload['request_payload_sha256'] === expectedRequestSha;
      });
      const ofKind = (kind: string) => scopedEvents.filter((event) => event.kind === kind);
      const unmatchedReceiptCount = events.filter((event) => event.kind !== 'job.prebootstrap-patch-admitted' && event.kind !== 'job.minion-spawned' && !scopedEvents.includes(event)).length;
      const creationClaimed = ofKind('worktree.prebootstrap-patch-creation-claimed');
      const patchStarted = ofKind('worktree.prebootstrap-patch-started');
      const patchApplied = ofKind('worktree.prebootstrap-patch-applied');
      const patchFailed = ofKind('worktree.prebootstrap-patch-failed');
      const setupFailed = ofKind('worktree.prebootstrap-setup-failed');
      const setupSucceeded = ofKind('worktree.prebootstrap-setup-succeeded');
      const publicationFailed = ofKind('worktree.prebootstrap-publication-failed');
      const dispatchFailed = ofKind('job.prebootstrap-patch-dispatch-failed');
      const setupStarted = ofKind('worktree.prebootstrap-setup-started');
      const workerSpawned = allOfKind('job.minion-spawned');
      const startedIndexes = setupStarted.map((event) => isRecord(event.payload) ? event.payload['setup_index'] : null);
      const setupProducerReceipts = setupStarted.map((started) => {
        const payload = isRecord(started.payload) ? started.payload : {};
        const index = payload['setup_index'];
        const matches = (event: EventRecord): boolean => {
          const candidate = isRecord(event.payload) ? event.payload : null;
          return candidate !== null && candidate['setup_index'] === index && candidate['worktree_path'] === payload['worktree_path'] &&
            candidate['command_sha256'] === payload['command_sha256'];
        };
        const spawns = ofKind('worktree.prebootstrap-setup-spawned').filter(matches);
        const outcomes = ofKind('worktree.prebootstrap-setup-process-settled').filter(matches);
        const spawn = spawns.length === 1 ? spawns[0] : undefined;
        const settled = outcomes.length === 1 ? outcomes[0] : undefined;
        const conflicting = spawns.length > 1 || outcomes.length > 1;
        return {
          setup_started_seq: started.seq,
          spawn_seq: spawn?.seq ?? null,
          outcome_seq: settled?.seq ?? null,
          setup_index: index,
          command_sha256: payload['command_sha256'] ?? null,
          spawn: spawn?.payload ?? null,
          outcome: settled?.payload ?? null,
          producer_state: conflicting ? 'conflicting_receipts_unknown' : settled !== undefined ? 'child_exit_result_recorded_group_state_unknown'
            : spawn !== undefined ? 'unknown' : 'spawn_receipt_missing_state_unknown',
        };
      });
      const setupSpawned = ofKind('worktree.prebootstrap-setup-spawned');
      const setupSettled = ofKind('worktree.prebootstrap-setup-process-settled');
      const laneReceiptEvents = [
        ...patchStarted, ...patchApplied, ...patchFailed, ...setupStarted, ...setupSpawned, ...setupSettled,
        ...setupSucceeded, ...setupFailed, ...publicationFailed,
      ];
      const laneReference = patchStarted[0]?.payload ?? patchApplied[0]?.payload ?? patchFailed[0]?.payload;
      const laneReferencePayload = isRecord(laneReference) ? laneReference : null;
      const laneIdentityConflict = laneReferencePayload !== null && laneReceiptEvents.some((event) => {
        const payload = event.payload;
        return !isRecord(payload) || payload['worktree_path'] !== laneReferencePayload['worktree_path'] || payload['branch'] !== laneReferencePayload['branch'] ||
          payload['base_sha'] !== laneReferencePayload['base_sha'];
      });
      const claimPayload = creationClaimed[0]?.payload;
      const claimRecord = isRecord(claimPayload) ? claimPayload : null;
      const firstPatchStart = isRecord(patchStarted[0]?.payload) ? patchStarted[0]!.payload as Record<string, unknown> : null;
      const claimConflict = laneReceiptEvents.length > 0 && (creationClaimed.length !== 1 || claimRecord === null || admissionRecord === null ||
        laneReferencePayload === null || claimRecord['repository_path'] !== admissionRecord['repository_path'] ||
        claimRecord['expected_base_sha'] !== laneReferencePayload['base_sha'] ||
        claimRecord['expected_base_tree'] !== admissionRecord['expected_base_tree'] ||
        firstPatchStart !== null && firstPatchStart['base_tree'] !== admissionRecord['expected_base_tree']);
      const setupProducerConflict = setupProducerReceipts.some((receipt) => receipt['producer_state'] === 'conflicting_receipts_unknown') ||
        [...setupSpawned, ...setupSettled].some((event) => setupStarted.filter((started) => {
          const start = isRecord(started.payload) ? started.payload : null;
          const candidate = isRecord(event.payload) ? event.payload : null;
          return start !== null && candidate !== null && candidate['setup_index'] === start['setup_index'] &&
            candidate['worktree_path'] === start['worktree_path'] && candidate['command_sha256'] === start['command_sha256'];
        }).length !== 1);
      const successOutcomeConflict = setupSucceeded.length === 1 && setupProducerReceipts.some((receipt) => {
        const outcome = receipt['outcome'];
        return !isRecord(outcome) || !Number.isSafeInteger(outcome['setup_index']) ||
          outcome['exit_code'] !== 0 || outcome['signal'] !== null || outcome['timed_out'] !== false || outcome['stopped'] !== false;
      });
      const producerOrderConflict = setupProducerReceipts.some((receipt) => {
        const startSeq = receipt['setup_started_seq'];
        const spawnSeq = receipt['spawn_seq'];
        const outcomeSeq = receipt['outcome_seq'];
        return typeof startSeq !== 'number' || (typeof spawnSeq === 'number' && spawnSeq <= startSeq) ||
          (typeof outcomeSeq === 'number' && (outcomeSeq <= startSeq || typeof spawnSeq === 'number' && outcomeSeq <= spawnSeq));
      });
      const orderingConflict = (patchApplied[0] !== undefined && (patchStarted.length !== 1 || patchStarted[0]!.seq >= patchApplied[0].seq)) ||
        (setupStarted.some((started) => patchApplied[0] === undefined || started.seq <= patchApplied[0].seq)) ||
        (setupSucceeded.length > 0 && patchApplied.length !== 1) ||
        (setupFailed.length > 0 && (patchApplied.length !== 1 || setupFailed[0]!.seq <= patchApplied[0]!.seq)) ||
        (setupSucceeded[0] !== undefined && (patchApplied[0] === undefined || patchApplied[0].seq >= setupSucceeded[0].seq ||
          producerOrderConflict || setupProducerReceipts.some((receipt) => receipt['outcome_seq'] === null ||
            typeof receipt['outcome_seq'] === 'number' && receipt['outcome_seq'] >= setupSucceeded[0]!.seq))) ||
        (publicationFailed[0] !== undefined && (setupSucceeded[0] === undefined || publicationFailed[0].seq <= setupSucceeded[0].seq)) ||
        (workerSpawned[0] !== undefined && (setupSucceeded[0] === undefined || workerSpawned[0]!.seq <= setupSucceeded[0].seq));
      const contradictoryReceipts = (patchApplied.length > 0 && patchFailed.length > 0) || (setupSucceeded.length > 0 && setupFailed.length > 0) ||
        (workerSpawned.length > 0 && (setupSucceeded.length !== 1 || setupFailed.length > 0 || patchFailed.length > 0 || publicationFailed.length > 0 ||
          dispatchFailed.some((failure) => failure.seq <= workerSpawned[0]!.seq)));
      const receiptConflict = unmatchedReceiptCount > 0 || new Set(startedIndexes).size !== startedIndexes.length ||
        startedIndexes.some((index) => !Number.isSafeInteger(index) || (index as number) < 0) || setupProducerConflict || successOutcomeConflict ||
        orderingConflict || contradictoryReceipts || laneIdentityConflict || claimConflict || creationClaimed.length > 1 ||
        [patchStarted, patchApplied, patchFailed, setupFailed, setupSucceeded, publicationFailed, dispatchFailed, workerSpawned]
          .some((receipts) => receipts.length > 1);
      const state = admitted.length !== 1 ? admitted.length === 0 ? 'no_admission_receipt' : 'conflicted_admission_receipts'
        : receiptConflict ? 'conflicted_receipts_unknown'
          : patchFailed.length > 0 ? 'patch_failed'
          : setupFailed.length > 0 ? 'setup_failed'
            : publicationFailed.length > 0 ? 'setup_succeeded_publication_failed'
              : setupSucceeded.length > 0 && dispatchFailed.length > 0 ? 'setup_succeeded_dispatch_failed'
                : setupSucceeded.length > 0 ? 'setup_succeeded'
                  : dispatchFailed.length > 0 ? 'worktree_admission_failed'
                    : patchApplied.length > 0 ? 'setup_in_progress_or_unknown'
                      : patchStarted.length > 0 ? 'patch_in_progress_or_unknown'
                        : creationClaimed.length > 0 ? 'creation_claimed_not_started_or_unknown' : 'admitted_not_started_or_unknown';
      json(res, 200, {
        job_id: jobId,
        state,
        admission: admitted.at(-1)?.payload ?? null,
        patch: patchFailed.at(-1)?.payload ?? patchApplied.at(-1)?.payload ?? patchStarted.at(-1)?.payload ?? null,
        setup: setupFailed.at(-1)?.payload ?? setupSucceeded.at(-1)?.payload ?? null,
        setup_producers: setupProducerReceipts,
        // A dispatch failure after the spawn means the worker was refused
        // before its briefing; that is not a recorded admission.
        worker_admission: workerSpawned.length === 0 ? 'unproven' : workerSpawned.length !== 1 ? 'conflicted'
          : dispatchFailed.length > 0 ? 'refused_after_spawn' : 'recorded',
        dispatch_failure: dispatchFailed.at(-1)?.payload ?? null,
        unmatched_receipt_count: unmatchedReceiptCount,
        events: events.map((event) => ({ seq: event.seq, kind: event.kind, payload: event.payload })),
        recovery: admitted.length === 0 ? 'No prebootstrap admission receipt is present; absence does not prove that no producer or source effect exists. Inspect the job, worktree creation custody and ledger before any new action.'
          : state === 'setup_succeeded' && workerSpawned.length === 1 ? 'Configured setup success and ordinary worker admission are recorded; this endpoint is observational only.'
            : state === 'setup_succeeded' ? 'Configured setup success is recorded but worker admission is unproven. This endpoint grants no continuation or retry; inspect job, lane and worker custody. Any new attempt requires a separately authorized fresh job/request.'
              : 'Do not replay this request, reapply the patch, rerun setup, clean the lane, or infer producer cessation. Inspect the retained lane, creation receipt and setup process records; only a separately authorized fresh job/request can retry.',
      });
      return true;
    }
    // #637: every fence currently gating a job — kind, subject, age, and what
    // releases it — in one authenticated read.
    const fencesMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/fences$/.exec(path);
    if (req.method === 'GET' && fencesMatch !== null) {
      if (!authed(req, res)) return true;
      const jobId = decodeURIComponent(fencesMatch[1] ?? '');
      const job = options.ledger.getJob(jobId);
      if (job === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      const fences = jobFenceInventory({ ledger: options.ledger, pendingProducerBlockers: options.pendingProducerBlockers,
        ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}) }, jobId);
      json(res, 200, {
        job_id: jobId,
        status: job.status,
        fences: fences.map((entry) => ({ kind: entry.kind, subject: entry.subject, since: entry.since, age_ms: entry.ageMs,
          detail: entry.detail, release: entry.release })),
      });
      return true;
    }
    // Canonical job amendments (owner ruling j-969): authenticated,
    // append-only, expected-contract-hash concurrency, audited provenance.
    // The bearer token is the service authority; approval provenance is
    // recorded but never inferred from body text or a caller-declared role.
    const contractMatch = /^\/api\/dispatch\/jobs\/([^/]+)\/contract$/.exec(path);
    if (req.method === 'GET' && contractMatch !== null) {
      const who = caller(req, res, path);
      if (who === null) return true;
      const jobId = decodeURIComponent(contractMatch[1] ?? '');
      // #678: a job token reads its own job's contract only.
      if (who.kind === 'job' && jobId !== who.jobId) {
        return refuseJobScope(res, who.jobId, path, `a job token reads its own job's contract only: the path names "${jobId}"`);
      }
      const job = options.ledger.getJob(jobId);
      if (job === null) {
        json(res, 404, { error: 'job_not_found', detail: `job "${jobId}" not found` });
        return true;
      }
      const contract = options.ledger.effectiveContract(jobId);
      const amendments = options.ledger.listJobAmendments(jobId);
      const revision = options.ledger.workRevisionState(jobId);
      json(res, 200, {
        job_id: jobId,
        version: contract?.version ?? 0,
        base_sha256: contract?.baseSha256 ?? null,
        contract_sha256: contract?.contractSha256 ?? null,
        effective_contract: contract?.text ?? null,
        // Owner rule 2: review waits until a delivery carries the required
        // revision (the highest material amendment version).
        work_revision: {
          required: revision.required,
          delivered: revision.delivered,
          pending: revision.required > revision.delivered,
        },
        amendments: amendments.map((amendment) => ({
          id: amendment.id,
          version: amendment.version,
          created_at: amendment.createdAt,
          body_sha256: amendment.bodySha256,
          supersedes: amendment.supersedes,
          approval: amendment.approval,
          effect: amendment.effect,
          previous_contract_sha256: amendment.previousContractSha256,
          contract_sha256: amendment.contractSha256,
        })),
      });
      return true;
    }
    if (req.method === 'POST' && path === '/api/dispatch/amendment') {
      if (!authed(req, res)) return true;
      let body: Record<string, unknown>;
      try {
        body = await readBody(req);
      } catch (error) {
        // Authenticated but unreadable bodies are audited like every other
        // refusal (unauthenticated attempts never reach this audit).
        options.ledger.appendCustomEvent({
          kind: 'job.amendment-rejected',
          jobId: '<unparseable-body>',
          payload: {
            code: 'invalid',
            reason: `amendment body could not be read (${error instanceof Error ? error.message.slice(0, 120) : 'unknown'})`,
          },
        });
        json(res, 400, { error: 'invalid_request', detail: 'amendment request body is malformed' });
        return true;
      }
      // Parse BEFORE any mutation: a malformed request is refused, never
      // half-applied. Approval provenance is REQUIRED (missing provenance is
      // an authorization failure, not a default), and every refusal at this
      // boundary is audited — including a null/array approval that would
      // otherwise throw before the audit.
      const rawApproval = body['approval'];
      const approvalRecord = typeof rawApproval === 'object' && rawApproval !== null && !Array.isArray(rawApproval)
        ? (rawApproval as Record<string, unknown>)
        : null;
      const approvalBy = approvalRecord === null ? undefined : optStrField(approvalRecord, 'by');
      const approvalReference = approvalRecord === null ? undefined : optStrField(approvalRecord, 'reference');
      const rawJobId = body['job_id'];
      const jobId = typeof rawJobId === 'string' && rawJobId.trim() !== '' ? rawJobId : '<invalid-or-missing-job>';
      if (approvalBy === undefined || approvalReference === undefined) {
        // An improperly authorized attempt is audited, never silently dropped.
        options.ledger.appendCustomEvent({
          kind: 'job.amendment-rejected',
          jobId,
          payload: { code: 'improper-authorization', reason: 'approval {by, reference} is required' },
        });
        json(res, 400, { error: 'improper_authorization', detail: 'approval {by, reference} is required' });
        return true;
      }
      let amendmentFields: {
        body: string;
        supersedes?: readonly string[];
        expectedContractSha256: string;
        idempotencyKey?: string;
        effect: AmendmentEffect;
      };
      try {
        const amendmentBody = strField(body, 'body');
        const supersedes = optStrArray(body, 'supersedes');
        const idempotencyKey = optStrField(body, 'idempotency_key');
        // Owner rule 1 (2026-10-08): the writer declares what the approved
        // change asks of the lane. Required — never defaulted.
        const effect = body['effect'];
        if (!isAmendmentEffect(effect)) {
          throw new Error(
            'effect is required: "material" (the approved change requires implementation — the candidate is outdated ' +
              'and any review of it is superseded), "evidence" (it corrects only the record — PR body, docs, diagnosis, ' +
              'cited names or counts — with no new work revision and no review supersession) or "administrative" ' +
              '(a clarification, typo or bookkeeping update)',
          );
        }
        amendmentFields = {
          body: amendmentBody,
          ...(supersedes !== undefined ? { supersedes } : {}),
          expectedContractSha256: strField(body, 'expected_contract_sha256'),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          effect,
        };
      } catch (error) {
        // Malformed shapes are audited like every other refusal; the reply
        // stays generic instead of leaking internal error text.
        const reason = error instanceof Error ? error.message.slice(0, 300) : 'malformed amendment request';
        options.ledger.appendCustomEvent({
          kind: 'job.amendment-rejected',
          jobId,
          payload: { code: 'invalid', reason },
        });
        // The effect refusal is the caller's own contract, safe to echo.
        json(res, 400, {
          error: 'invalid_request',
          detail: reason.startsWith('effect is required') ? reason : 'amendment request is malformed',
        });
        return true;
      }
      const result = options.ledger.addJobAmendment({
        jobId,
        ...amendmentFields,
        approval: { by: approvalBy, reference: approvalReference },
      });
      if (result.status === 'accepted') {
        // Owner rule 3: an approved MATERIAL change makes the reviewed
        // candidate obsolete — stop spending review on it now, before any
        // continuation is sent. The writer's gate re-proves the stop.
        const revision = options.ledger.workRevisionState(jobId);
        let supersession: 'none' | 'started' = 'none';
        if (!result.idempotent && result.amendment.effect === 'material') {
          // The pass also withdraws a queued review request for the obsolete
          // candidate; `started` reports whether a review owned the lane.
          if (options.wave.activeReview(jobId) !== null) supersession = 'started';
          track(options.wave.supersedeReviews({
            jobId,
            reason: `material amendment #${result.amendment.version} accepted (${result.amendment.approval.reference.slice(0, 120)})`,
            by: result.amendment.approval.by,
          }).then(
            (outcome) => {
              log(outcome.confirmed ? 'info' : 'warn', 'review superseded by a material amendment', {
                job: jobId, rounds: outcome.roundIds.join(','), confirmed: outcome.confirmed, detail: outcome.detail,
              });
            },
            (error: unknown) => {
              log('error', 'review supersession after a material amendment failed', { job: jobId, error: String(error) });
            },
          ));
        }
        json(res, 200, {
          status: 'accepted',
          idempotent: result.idempotent,
          amendment: {
            id: result.amendment.id,
            version: result.amendment.version,
            created_at: result.amendment.createdAt,
            body_sha256: result.amendment.bodySha256,
            supersedes: result.amendment.supersedes,
            approval: result.amendment.approval,
            effect: result.amendment.effect,
            previous_contract_sha256: result.amendment.previousContractSha256,
            contract_sha256: result.amendment.contractSha256,
          },
          contract: {
            version: result.contract.version,
            base_sha256: result.contract.baseSha256,
            contract_sha256: result.contract.contractSha256,
          },
          work_revision: {
            required: revision.required,
            delivered: revision.delivered,
            pending: revision.required > revision.delivered,
          },
          review_supersession: supersession,
        });
        return true;
      }
      const status = result.code === 'job-not-found'
        ? 404
        : result.code === 'stale' || result.code === 'idempotency-conflict'
          ? 409
          : 400;
      json(res, status, {
        status: 'rejected',
        error: result.code,
        detail: result.reason,
        ...(result.currentContractSha256 !== undefined ? { current_contract_sha256: result.currentContractSha256 } : {}),
        ...(result.currentVersion !== undefined ? { current_version: result.currentVersion } : {}),
      });
      return true;
    }
    if (req.method === 'POST' && path === '/api/silas/directive') {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const body = await readBody(req);
      const jobId = strField(body, 'job_id');
      const directive = strField(body, 'directive');
      const fingerprint = optStrField(body, 'blocker_fingerprint');
      const conflictPrUrl = optStrField(body, 'conflict_pr_url');
      // Firing-rule provenance (issue #117, g21): the named Silas rule the
      // digest row answered. Validated against the registry AND this
      // route's receipt contract; the receipt below carries it so the
      // chief's trackers can audit rule hits. Verdict-rung rules consume a
      // specific verdict round, so the round id is required there and must
      // belong to THIS job — a fabricated or foreign round is refused.
      const ruleField = strictOptStrField(body, 'rule_id');
      const ruleId = parseSilasRouteRuleId('directive', ruleField);
      const sourceRoundId = strictOptStrField(body, 'source_round_id');
      if (sourceRoundId !== undefined && ruleId === null) {
        throw new Error('source_round_id must be paired with a rule_id');
      }
      if (ruleId !== null && isVerdictRungRule(ruleId)) {
        if (sourceRoundId === undefined) {
          throw new Error(`rule_id "${ruleId}" consumes a verdict round — source_round_id is required`);
        }
        if (options.ledger.getRound(sourceRoundId)?.jobId !== jobId) {
          throw new Error(`source_round_id "${sourceRoundId}" is not a round of job "${jobId}"`);
        }
      }
      const requestIdField = optStrField(body, 'request_id');
      const completionHandoff = completionHandoffField(body);
      const job = options.ledger.getJob(jobId);
      if (job === null) throw new Error(`job "${jobId}" not found`);
      // A replay of a stored id reads its recorded outcome on any lane.
      const storedRequest = requestIdField === undefined ? null : options.ledger.getDirective(requestIdField);
      if (isJobTerminal(job.status) && storedRequest === null) {
        throw new Error(`job "${jobId}" is ${job.status} — terminal lanes take no directives`);
      }
      // Owner rules 3/5: a NEW writer request on a lane under review is
      // admitted only when an approved material change made the reviewed
      // candidate obsolete (the gate below supersedes the review before any
      // prompt); otherwise the branch stays frozen until the verdict. A
      // replay of an existing request id starts nothing and skips this.
      // Synchronous with the intent write below: no review can arm between.
      if (requestIdField === undefined || options.ledger.getDirective(requestIdField) === null) {
        if (policyStoppedLane(res, jobId, 'directive')) return true;
        try {
          options.wave.assertWriterAdmissible(jobId);
        } catch (error) {
          if (error instanceof ReviewInProgressError) {
            json(res, 409, { error: 'review_in_progress', detail: error.message, round_ids: error.roundIds });
            return true;
          }
          throw error;
        }
      }
      // A fresh tagged GitLab ask must still name the offered MR and the
      // current eligible head at this exact synchronous intent boundary.
      // Stored request-id readback remains unchanged.
      let conflictBinding = storedRequest === null ? null
        : readGitLabConflictBinding((JSON.parse(storedRequest.payload) as { gitlab_conflict?: unknown }).gitlab_conflict);
      if (storedRequest === null && ruleId === 'pr-conflict-rebase') {
        const proved = gitLabConflictIntent({ ledger: options.ledger, worktrees: ops.worktrees, jobId, fingerprint, conflictPrUrl });
        if (proved.refusal !== null) {
          // Each cause is named: a malformed ask is the caller's to fix; a
          // live directive is the same refusal the ledger gives a GitHub ask.
          const { kind, message } = proved.refusal;
          if (kind === 'invalid_request') json(res, 400, { error: 'bad_request', detail: message });
          else json(res, 409, { error: kind === 'lane_owned' ? 'ambiguous_repeat' : kind === 'fenced' ? 'lane_fenced' : 'conflict_offer_stale', detail: message });
          return true;
        }
        conflictBinding = proved.binding;
      } else if (conflictBinding !== null && (conflictPrUrl === undefined || canonicalGitLabMrUrl(conflictPrUrl) !== conflictBinding.prUrl)) {
        // A request-id replay reads the accepted work, never retargets it to
        // another MR (even one at the same source SHA).
        json(res, 409, { error: 'request_conflict', detail: 'request id is bound to a different GitLab merge request' });
        return true;
      }
      // Durable intent BEFORE any prompt/spawn side effect (the PR133
      // timeout window: the old flow awaited the whole model turn before
      // recording anything). A retry of the same request id replays to the
      // same row; any different request id while one is live fails CLOSED
      // with the live request named — never a second concurrent turn.
      let begun;
      try {
        begun = options.ledger.beginDirectiveIntent({
          jobId,
          directive,
          holder: 'silas-ops',
          sourceContext: { ...(ruleId === null ? {} : { ruleId }), ...(sourceRoundId === undefined ? {} : { sourceRoundId }) },
          ...(fingerprint !== undefined ? { blockerFingerprint: fingerprint } : {}),
          ...(conflictBinding === null ? {} : { gitlabConflict: conflictBinding }),
          ...(requestIdField !== undefined ? { requestId: requestIdField } : {}),
          ...(completionHandoff !== undefined ? { handoff: completionHandoff } : {}),
          ...(ownerConfirmed(body) ? { ownerAccepted: true } : {}),
        });
      } catch (error) {
        if (error instanceof AmbiguousDirectiveError) {
          json(res, 409, { error: 'ambiguous_repeat', detail: error.message });
          return true;
        }
        if (error instanceof DirectiveConflictError || error instanceof PhaseHandoffConflictError) {
          json(res, 409, { error: 'request_conflict', detail: error.message });
          return true;
        }
        if (error instanceof LaneWriterConflictError) {
          json(res, 409, { error: 'writer_conflict', detail: error.message });
          return true;
        }
        throw error;
      }
      const intent = begun.record;
      if (intent.state === 'settled' || intent.state === 'failed' || intent.state === 'retired') {
        // A consumed request id never re-runs (recovered capacity is not
        // permission): report the durable outcome; changed work needs a
        // NEW request id. A retired id is consumed exactly like settled/
        // failed — its control closure is not permission to replay it.
        json(res, 200, {
          request_id: intent.requestId,
          job_id: jobId,
          state: directiveStateName(intent),
          replay: true,
          payload_hash: intent.payloadHash,
          minion_id: intent.admissionMinion,
          fail_reason: intent.failReason,
          // A caller who only uses this replay path learns the same
          // retirement/abandonment facts the GET readback exposes — the id
          // is consumed and why/when, never a success or no-effect claim.
          ...(intent.state === 'retired' ? retirementReadback(intent) : {}),
          ...(intent.abandonedAt === null ? {} : abandonmentReadback(intent)),
          note:
            intent.state === 'retired'
              ? 'this request id was retired after server-verified writer cessation — it never re-runs; submit changed work under a new request id'
              : intent.abandonedAt !== null
                ? `${ABANDONED_NOTE}; submit changed work under a new request id`
                : 'this request id already reached a terminal state — submit changed work under a new request id',
        });
        return true;
      }
      if (!begun.created) {
        // A REPLAY of a live request (the PR133 timeout window): the same
        // durable request is already in flight — accepted again, and the
        // identical turn is never doubled. Readback carries the outcome.
        json(res, 202, {
          request_id: intent.requestId,
          job_id: jobId,
          state: intent.state,
          replay: true,
          note: 'this request is already live — no second turn was started; read back GET /api/silas/directives/{request_id}',
        });
        return true;
      }
      // The durable intent proves which request owns the lane; reserve its
      // in-process admission before the first async wait so an authenticated
      // bin cannot close the job before any minion row exists. A stale
      // historical intent after a crash is NOT permanent runtime ownership.
      const releaseAdmission = options.ledger.beginJobAdmission(jobId, `directive ${intent.requestId}`);
      // The async turn stays owned and tracked by THIS server instance
      // (the existing directiveControllers/inFlight coordinator — no
      // detached helper, no second chief). Late errors surface durably.
      const controller = new AbortController();
      directiveControllers.add(controller);
      const run = (async (): Promise<void> => {
        // Owner rule 3: writing starts only after every review that owns the
        // lane has been superseded AND proven stopped. An unproven stop
        // refuses this request with positive no-effect proof (no prompt was
        // ever handed to a worker); the gate already escalated to Gru.
        try {
          await options.wave.clearLaneForWriter({ jobId, writer: `directive ${intent.requestId}` });
        } catch (error) {
          if (!(error instanceof ReviewSupersessionUnconfirmedError)) throw error;
          const reason = `refused before any prompt: ${error.message}`;
          options.ledger.failDirective({ requestId: intent.requestId, reason });
          const phase = options.ledger.findPhaseHandoffByRequest({ jobId, requestId: intent.requestId });
          if (phase !== null && phase.state === 'awaiting') {
            options.ledger.closePhaseHandoff({ phaseId: phase.phaseId, reason: `directive request failed: ${reason}` });
          }
          directiveControllers.delete(controller);
          log('warn', 'silas directive refused: the superseded review could not be proven stopped', {
            job: jobId, request: intent.requestId, detail: error.detail,
          });
          return;
        }
        await executeAcceptedDirective({
          registry: ops.registry, ledger: options.ledger, worktrees: ops.worktrees,
          notifications: ops.notifications, pendingProducerBlockers: options.pendingProducerBlockers,
          signal: controller.signal,
          ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
          ...(options.retrySettlement !== undefined ? { retrySettlement: options.retrySettlement } : {}),
          ...(options.observeBlindTurn !== undefined ? { observeBlindTurn: options.observeBlindTurn } : {}),
          ...(options.lessons !== undefined ? { lessons: options.lessons } : {}),
          ...(options.childWorkers !== undefined ? { parentTools: (agentId: string) => options.childWorkers!.parentTools(agentId) } : {}),
        }, intent.requestId);
      })().catch((error: unknown) => {
        log('error', 'silas directive bookkeeping failed after admission', {
          job: jobId,
          request: intent.requestId,
          error: String(error),
        });
        try {
          options.ledger.recordDirectiveReconcile({
            requestId: intent.requestId,
            note: `post-admission bookkeeping error: ${String(error)}`,
          });
        } catch {
          // The ledger itself failed — the event log already carries what
          // committed; boot reconciliation reads it.
        }
      }).finally(() => {
        directiveControllers.delete(controller);
        releaseAdmission();
      });
      track(run);
      // Accepted ≠ admitted: 202 reports the durable INTENT; actual native
      // admission and the terminal receipt land on the request's record
      // and are readable via GET /api/silas/directives/{request_id}.
      json(res, 202, {
        request_id: intent.requestId,
        job_id: jobId,
        state: 'dispatching',
        work_revision: intent.workRevision ?? 0,
        note: 'accepted — dispatching is not admission; read back GET /api/silas/directives/{request_id}',
      });
      return true;
    }
    const rebriefReadback = /^\/api\/silas\/rebriefs\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && rebriefReadback !== null) {
      if (!authed(req, res)) return true;
      const markerId = decodeURIComponent(rebriefReadback[1]!);
      const marker = options.ledger.listPendingRebriefs().find((row) => row.id === markerId);
      const decision = options.ledger.getRebriefRecoveryDecision(markerId);
      const abandonment = options.ledger.rebriefAbandonment(markerId);
      if (marker === undefined && decision === null && abandonment === null) { json(res, 404, { error: 'not_found' }); return true; }
      json(res, 200, { marker_id: markerId, markers: marker === undefined ? [] : options.ledger.listPendingRebriefs({ jobId: marker.jobId }),
        ...(abandonment === null ? {} : { state: 'abandoned', job_id: abandonment.jobId, payload_hash: abandonment.payloadHash,
          abandoned_at: abandonment.abandonedAt, abandoned_by: abandonment.abandonedBy, abandon_reason: abandonment.abandonReason,
          abandonment_event_seq: abandonment.eventSeq, hold_released_by: abandonment.holdReleasedBy, hold_released_at: abandonment.holdReleasedAt }),
        recovery_decision: decision, recovery_owner: options.ledger.recoveryOwnerReadback('rebrief', markerId),
        recovery_decision_events: options.ledger.recoveryDecisionHistory('rebrief', markerId).map((history) => options.ledger.getEvent(history.eventSeq)),
        current_inspection_obligations: options.ledger.recoveryDecisionHistory('rebrief', markerId)
          .filter((history) => history.currentInspectionObligationId !== null).map((history) => options.ledger.getObligation(history.currentInspectionObligationId!)),
        current_action_obligation_lineages: options.ledger.rebriefCurrentActionObligationLineages(markerId),
        receipt_evidence: marker === undefined ? null : options.ledger.rebriefReceiptEvidence(markerId),
        receipt_evidence_sha256: marker === undefined ? null : options.ledger.rebriefReceiptEvidence(markerId).sha256,
        current_approved_authority: marker === undefined ? null : options.ledger.directiveCurrentAuthority(marker.jobId),
        recovery_subject_sha256: marker === undefined ? null : options.ledger.recoverySubject('rebrief', markerId).snapshotSha256,
        current_authority_epoch: marker === undefined ? null : options.ledger.directiveRecoveryEpoch(marker.jobId),
        recovery_obligation: marker === undefined ? null : options.ledger.recoveryObligation(marker.jobId, 'rebrief', markerId) });
      return true;
    }
    const ownerResolution = /^\/api\/silas\/(directives|rebriefs)\/([^/]+)\/owner-resolution(?:\/(confirm-stop))?$/.exec(path);
    if (req.method === 'POST' && ownerResolution !== null) {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const body = await readBody(req);
      // The owner barrier, the consumed-identity replay and the lane/HEAD
      // freshness read live in `recoveryOwnerActionFromRoute`, which the
      // owner-approval service's executor calls with the card's own decision
      // attribution: one guard for the route and the card.
      const attribution = { by: body['by'], confirmIntent: body['confirm_intent'] };
      if (!isOwnerDecision(attribution)) {
        json(res, 400, { error: 'bad_request', detail: OWNER_CONFIRMATION_REQUIRED });
        return true;
      }
      const number = (key: string): number => {
        const value = body[key];
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new DirectiveCheckpointError(`owner action requires ${key}`);
        return value;
      };
      try {
        const input: RecoveryOwnerActionInput = { kind: ownerResolution[1] === 'directives' ? 'directive' : 'rebrief',
          subjectId: decodeURIComponent(ownerResolution[2]!), resolutionId: strField(body, 'resolution_id'),
          transferEventSeq: number('expected_transfer_event_seq'), expectedTransferFingerprint: strField(body, 'expected_transfer_fingerprint'),
          expectedSubjectSha256: strField(body, 'expected_subject_sha256'), expectedTargetGeneration: number('expected_target_generation'),
          expectedTargetPlanRevision: number('expected_target_plan_revision'), expectedLineageSha256: strField(body, 'expected_lineage_sha256'),
          expectedEpoch: number('expected_epoch'), expectedHead: strField(body, 'expected_head'), expectedWorkRevision: number('expected_work_revision'),
          expectedContractSha256: strField(body, 'expected_contract_sha256'), reason: strField(body, 'reason') };
        const outcome = recoveryOwnerActionFromRoute({ ledger: options.ledger, worktrees: ops.worktrees, attribution, action: input,
          expectedResolutionFingerprint: ownerResolution[3] === 'confirm-stop' ? strField(body, 'expected_resolution_fingerprint') : null });
        json(res, 200, { event_seq: outcome.event.seq, idempotent: outcome.idempotent, receipt: outcome.event,
          note: 'recorded explicit owner action only — job parking, notification Ack, other holds and work execution are unchanged' });
      } catch (error) {
        if (error instanceof OwnerDecisionRequiredError) { json(res, 400, { error: 'bad_request', detail: error.message }); return true; }
        if (!(error instanceof DirectiveCheckpointError || error instanceof DirectiveRetirementError)) throw error;
        json(res, 409, { error: 'owner_resolution_refused', detail: error.message });
      }
      return true;
    }
    const directiveRecovery = /^\/api\/silas\/(directives|rebriefs)\/([^/]+)\/recover$/.exec(path);
    if (req.method === 'POST' && directiveRecovery !== null) {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const body = await readBody(req);
      const requestId = decodeURIComponent(directiveRecovery[2]!);
      const decision = body['decision'];
      const generation = body['expected_generation'];
      const epoch = body['expected_epoch'];
      if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0 ||
          typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0 ||
          typeof decision !== 'object' || decision === null || Array.isArray(decision)) {
        json(res, 400, { error: 'bad_request', detail: 'recover requires expected_generation, expected_epoch and a concrete decision' });
        return true;
      }
      const choice = decision as Record<string, unknown>;
      const direct = directiveRecovery[1] === 'directives';
      // `rebrief-successor` and `reconcile-admitted` (#470) judge native
      // directive debt only; `reconcile-completed` is legacy-marker only.
      const kinds = direct ? ['successor', 'rebrief-successor', 'owner-decision', 'reconcile-admitted'] : ['successor', 'owner-decision', 'reconcile-completed'];
      if (body['by'] !== 'gru' || typeof choice['kind'] !== 'string' || !kinds.includes(choice['kind'])) {
        json(res, 400, { error: 'bad_request', detail: `concrete recovery judgment must be attributed to Gru and be one of ${kinds.join(', ')}; generic Ops holds are not decisions` });
        return true;
      }
      // Executing judgments bind current approved authority; an owner
      // transfer or a reconciliation to a recorded admission starts no work.
      const authorityBound = choice['kind'] !== 'owner-decision' && choice['kind'] !== 'reconcile-admitted';
      const revision = body['expected_work_revision'];
      if (authorityBound && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
          typeof body['expected_contract_sha256'] !== 'string' || !/^[a-f0-9]{64}$/.test(body['expected_contract_sha256']))) {
        json(res, 400, { error: 'bad_request', detail: 'successor requires current expected_work_revision and expected_contract_sha256' });
        return true;
      }
      try {
        const recoveryInput = { ledger: options.ledger, worktrees: ops.worktrees,
          pendingProducerBlockers: options.pendingProducerBlockers,
          ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
          requestId, generation, expectedPayloadHash: strField(body, 'expected_payload_hash'),
          expectedHead: strField(body, 'expected_head'), expectedEpoch: epoch,
          ...(authorityBound ? { expectedWorkRevision: revision as number, expectedContractSha256: strField(body, 'expected_contract_sha256') } : {}), reason: strField(body, 'reason'),
        } as const;
        let outcome: ReturnType<typeof recoverInterruptedDirectiveFromRoute> | ReturnType<typeof recoverInterruptedRebriefFromRoute>;
        if (choice['kind'] === 'reconcile-completed') {
          outcome = recoverInterruptedRebriefFromRoute({ ...recoveryInput, markerId: requestId,
            decision: { kind: 'reconcile-completed', inspectionRequestId: strField(choice, 'inspection_request_id') },
            expectedReceiptEvidenceSha256: strField(body, 'expected_receipt_evidence_sha256') });
        } else {
          // A successor stops an active obsolete review first. Consumed
          // generations are ledger-only, even after the lane is gone: neither
          // an exact nor a conflicting replay may stop work.
          const clearObsoleteReview = async (jobId: string | undefined, consumed: boolean, writer: string,
            validate: (lane: { readonly id: string; readonly resolvedHead: string }) => string | null): Promise<void> => {
            if (consumed || jobId === undefined || options.wave.activeReview(jobId) === null) return;
            const lane = resolveRetirementLane(ops.worktrees, jobId);
            const cleared = validate({ id: lane.id, resolvedHead: resolveGitCommit(lane.path, 'HEAD') });
            if (cleared === null) return;
            try {
              options.wave.assertWriterAdmissible(cleared); // only approved obsolete candidates
              await options.wave.clearLaneForWriter({ jobId: cleared, writer });
            } catch (error) { throw new DirectiveCheckpointError(`obsolete review writer clearance remains unproven: ${String(error)}`); }
          };
          // Re-resolve/revalidate after the awaited positive stop. The
          // retirement/decision predicates are unchanged; clearance grants
          // neither cessation of any other producer nor fresh work permission.
          if (direct) {
            const nativeDecision = choice['kind'] === 'successor'
              ? { kind: 'successor' as const, requestId: strField(choice, 'request_id'), directive: strField(choice, 'directive') }
              : choice['kind'] === 'rebrief-successor'
                ? { kind: 'rebrief-successor' as const, requestId: strField(choice, 'request_id'), note: strField(choice, 'note') }
                : choice['kind'] === 'reconcile-admitted'
                  ? { kind: 'reconcile-admitted' as const, admittedRequestId: strField(choice, 'admitted_request_id') }
                  : { kind: 'owner-decision' as const, obligationId: strField(choice, 'obligation_id') };
            if (nativeDecision.kind === 'successor' || nativeDecision.kind === 'rebrief-successor') {
              await clearObsoleteReview(options.ledger.getDirective(requestId)?.jobId,
                options.ledger.recoveryDecisionHistory('directive', requestId).some((entry) => entry.generation === generation),
                `${nativeDecision.kind === 'successor' ? 'directive' : 'rebrief'} ${nativeDecision.requestId}`,
                (lane) => options.ledger.validateRecoverySuccessorBeforeWriterClearance({ ...recoveryInput, subjectKind: 'directive', decision: nativeDecision, lane }));
            }
            outcome = recoverInterruptedDirectiveFromRoute({ ...recoveryInput, decision: nativeDecision });
          } else {
            const markerDecision = choice['kind'] === 'successor'
              ? { kind: 'successor' as const, requestId: strField(choice, 'request_id'), directive: strField(choice, 'directive') }
              : { kind: 'owner-decision' as const, obligationId: strField(choice, 'obligation_id') };
            const receiptSha256 = strField(body, 'expected_receipt_evidence_sha256');
            if (markerDecision.kind === 'successor') {
              await clearObsoleteReview(options.ledger.listPendingRebriefs().find((entry) => entry.id === requestId)?.jobId,
                options.ledger.getRebriefRecoveryDecision(requestId, generation) !== null, `directive ${markerDecision.requestId}`,
                (lane) => options.ledger.validateRecoverySuccessorBeforeWriterClearance({ ...recoveryInput, subjectKind: 'rebrief', markerId: requestId,
                  expectedReceiptEvidenceSha256: receiptSha256, decision: markerDecision, lane }));
            }
            outcome = recoverInterruptedRebriefFromRoute({ ...recoveryInput, markerId: requestId, decision: markerDecision, expectedReceiptEvidenceSha256: receiptSha256 });
          }
        }
        if (choice['kind'] === 'owner-decision') surfaceRecoveryOwnerTransfer({ ledger: options.ledger, notifications: ops.notifications },
          directiveRecovery[1] === 'directives' ? 'directive' : 'rebrief', requestId);
        // Execution is owned by the same server and scheduled once only. A
        // rebrief successor clears the lane like any accepted rebrief.
        if (!outcome.idempotent && outcome.successor !== null) {
          const controller = new AbortController();
          directiveControllers.add(controller);
          const run = executeAcceptedDirective({ registry: ops.registry, ledger: options.ledger, worktrees: ops.worktrees,
            clearLaneForWriter: (input) => options.wave.clearLaneForWriter(input),
            notifications: ops.notifications, pendingProducerBlockers: options.pendingProducerBlockers, signal: controller.signal,
            ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
            ...(options.retrySettlement !== undefined ? { retrySettlement: options.retrySettlement } : {}),
            ...(options.observeBlindTurn !== undefined ? { observeBlindTurn: options.observeBlindTurn } : {}),
            ...(options.lessons !== undefined ? { lessons: options.lessons } : {}),
            ...(options.childWorkers !== undefined ? { parentTools: (agentId: string) => options.childWorkers!.parentTools(agentId) } : {}),
          }, outcome.successor.requestId).finally(() => directiveControllers.delete(controller));
          track(run);
        }
        json(res, !outcome.idempotent && outcome.successor !== null ? 202 : 200,
          { request_id: requestId, idempotent: outcome.idempotent, successor_request_id: outcome.successor?.requestId ?? null,
            // Contract revision 1: a replay returns the stored custody verdict; a
            // decision recorded before the field existed replays as null.
            custody_verdict: 'custody_verdict' in outcome ? outcome.custody_verdict : null });
      } catch (error) {
        if (!(error instanceof DirectiveCheckpointError || error instanceof DirectiveRetirementError)) throw error;
        // The refusal names what holds the lane (#637), so a stuck lane can act on it.
        json(res, 409, { error: 'recovery_refused', detail: error.message,
          ...(error instanceof DirectiveRetirementError && error.blockers.length > 0 ? { blockers: error.blockers } : {}) });
      }
      return true;
    }
    const directiveRetirement = /^\/api\/silas\/directives\/([^/]+)\/retire$/.exec(path);
    if (req.method === 'POST' && directiveRetirement !== null) {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const requestId = decodeURIComponent(directiveRetirement[1] ?? '');
      const body = await readBody(req);
      const expectedJobId = strField(body, 'expected_job_id');
      const expectedStateRaw = strField(body, 'expected_state');
      if (expectedStateRaw !== 'dispatching' && expectedStateRaw !== 'admitted') {
        throw new Error('expected_state must be "dispatching" or "admitted"');
      }
      const expectedState = expectedStateRaw as LiveDirectiveState;
      // Git object ids and sha256 hex digests are lowercase; normalizing
      // before the fingerprint/compare keeps a valid uppercase spelling
      // from failing as a misdirecting `stale_head`/`request_mismatch`.
      const expectedPayloadHash = strField(body, 'expected_payload_hash').trim().toLowerCase();
      const expectedHead = strField(body, 'expected_head').trim().toLowerCase();
      if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(expectedHead)) {
        throw new Error('expected_head must be a full git object id (40 or 64 hex characters)');
      }
      const currentRow = options.ledger.getDirective(requestId);
      if (currentRow === null) {
        json(res, 404, { error: 'not_found', detail: `directive request "${requestId}" not found` });
        return true;
      }
      // A settled/failed row is refused by the ledger before any expectation
      // is read: its body context is not validated here.
      let context: ReturnType<typeof retirementContextFields> = {};
      if (currentRow.state === 'retired') {
        // A retired row's replay identity is the recorded intent: a body that
        // is not a complete, well-formed context can never be it.
        try { context = retirementContextFields(body, currentRow); } catch (error) {
          if (!(error instanceof Error)) throw error;
          json(res, 409, { error: 'retire_conflict', detail: `directive request "${requestId}" was retired under a recorded intent — ` +
            `replay it with the recorded retire_expected_* fields from GET /api/silas/directives/${requestId} (${error.message})` });
          return true;
        }
      } else if (currentRow.state !== 'settled' && currentRow.state !== 'failed') context = retirementContextFields(body, currentRow);
      const reason = strField(body, 'reason');
      const by = strField(body, 'by');
      let outcome: ReturnType<typeof retireInterruptedDirectiveFromRoute>;
      try {
        outcome = retireInterruptedDirectiveFromRoute({
          ledger: options.ledger,
          worktrees: ops.worktrees,
          ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
          pendingProducerBlockers: options.pendingProducerBlockers,
          requestId,
          expected: {
            jobId: expectedJobId,
            state: expectedState,
            payloadHash: expectedPayloadHash,
            head: expectedHead,
            context,
          },
          reason,
          by,
        });
      } catch (error) {
        if (directiveControlRefusal(res, error)) return true;
        throw error;
      }
      const record = outcome.record;
      json(res, 200, {
        request_id: record.requestId,
        job_id: record.jobId,
        state: record.state,
        idempotent: outcome.idempotent,
        admission_seq: record.admissionSeq,
        minion_id: record.admissionMinion,
        ...retirementReadback(record),
        phase_handoff_closed: outcome.phaseClosed,
        note:
          'control ownership closed after server-verified writer cessation — no delivery and no no-effect outcome is claimed; ' +
          'the work remains unfinished and lane continuation requires a fresh authorized request',
      });
      return true;
    }
    // A canceled request's debt settled while its job stays parked (#564):
    // the same closeout, with S3' instead of the bin. The path names the
    // request, so the job comes from the row; the closeout itself adds no
    // authority and evaluates the same `/retire` guard set.
    const directiveCloseout = /^\/api\/silas\/directives\/([^/]+)\/closeout$/.exec(path);
    if (req.method === 'POST' && directiveCloseout !== null) {
      if (!authed(req, res)) return true;
      if (silasOpsOr503(res) === null) return true;
      const closeout = options.closeout;
      if (closeout === undefined) {
        json(res, 503, { error: 'closeout_not_hosted', detail: 'the canceled-request closeout is not hosted on this service' });
        return true;
      }
      const requestId = decodeURIComponent(directiveCloseout[1] ?? '');
      const record = options.ledger.getDirective(requestId);
      if (record === null) {
        json(res, 404, { error: 'not_found', detail: `no directive request "${requestId}"` });
        return true;
      }
      const body = await readBody(req);
      // `reason` is validated by the closeout's own rule (400 `invalid_reason`),
      // exactly as a binning request's is: one spelling of the refusal.
      const result = closeout.requestBinning(record.jobId, { reason: body['reason'], by: body['by'] }, { mode: 'keep-parked', requestId });
      json(res, result?.status ?? 409, result?.body ?? { error: 'request_closeout_not_applicable',
        detail: `job "${record.jobId}" has no deferred request to close out while it stays parked — read GET /api/silas/directives/${requestId}` });
      return true;
    }
    // Owner abandonment of a live request whose custody is unknown: the
    // owner's explicit decision (by "owner", confirm_intent), never Gru's;
    // never evidence of anything.
    const directiveAbandonment = /^\/api\/silas\/directives\/([^/]+)\/abandon$/.exec(path);
    if (req.method === 'POST' && directiveAbandonment !== null) {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const requestId = decodeURIComponent(directiveAbandonment[1] ?? '');
      const body = await readBody(req);
      if (!ownerConfirmed(body)) {
        json(res, 400, { error: 'bad_request', detail: OWNER_CONFIRMATION_REQUIRED });
        return true;
      }
      const expectedJobId = strField(body, 'expected_job_id');
      const expectedState = strField(body, 'expected_state');
      if (expectedState !== 'dispatching' && expectedState !== 'admitted' && expectedState !== 'abandoned') {
        throw new Error('expected_state must be "dispatching" or "admitted" (or "abandoned" to replay an abandonment)');
      }
      const expectedPayloadHash = strField(body, 'expected_payload_hash').trim().toLowerCase();
      const reason = strField(body, 'reason');
      let outcome: ReturnType<typeof abandonLiveDirectiveFromRoute>;
      try {
        outcome = abandonLiveDirectiveFromRoute({ ledger: options.ledger, worktrees: ops.worktrees,
          ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
          pendingProducerBlockers: options.pendingProducerBlockers, requestId,
          expected: { jobId: expectedJobId, state: expectedState, payloadHash: expectedPayloadHash }, reason, by: 'owner' });
      } catch (error) {
        if (directiveControlRefusal(res, error)) return true;
        throw error;
      }
      const record = outcome.record;
      const facts = outcome.event.payload as { unknown?: unknown; retirement_refused?: unknown };
      json(res, 200, {
        request_id: record.requestId,
        job_id: record.jobId,
        state: directiveStateName(record),
        idempotent: outcome.idempotent,
        admission_seq: record.admissionSeq,
        minion_id: record.admissionMinion,
        ...abandonmentReadback(record),
        fail_reason: record.failReason,
        unknown: facts.unknown,
        retirement_refused: facts.retirement_refused,
        abandonment_event_seq: outcome.event.seq,
        note: ABANDONED_NOTE,
      });
      return true;
    }
    const rebriefAbandonment = /^\/api\/silas\/rebriefs\/([^/]+)\/abandon$/.exec(path);
    if (req.method === 'POST' && rebriefAbandonment !== null) {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const markerId = decodeURIComponent(rebriefAbandonment[1] ?? '');
      const body = await readBody(req);
      if (!ownerConfirmed(body)) {
        json(res, 400, { error: 'bad_request', detail: OWNER_CONFIRMATION_REQUIRED });
        return true;
      }
      const expectedJobId = strField(body, 'expected_job_id');
      const expectedPayloadHash = strField(body, 'expected_payload_hash').trim().toLowerCase();
      const reason = strField(body, 'reason');
      let outcome: ReturnType<typeof abandonPendingRebriefFromRoute>;
      try {
        outcome = abandonPendingRebriefFromRoute({ ledger: options.ledger, worktrees: ops.worktrees,
          ...(options.workerGate !== undefined ? { workerGate: options.workerGate } : {}),
          pendingProducerBlockers: options.pendingProducerBlockers, markerId,
          expected: { jobId: expectedJobId, payloadHash: expectedPayloadHash }, reason, by: 'owner' });
      } catch (error) {
        if (directiveControlRefusal(res, error)) return true;
        throw error;
      }
      const facts = outcome.event.payload as { markers?: readonly { id?: unknown }[]; unknown?: unknown; retirement_refused?: unknown };
      json(res, 200, { marker_id: markerId, job_id: outcome.record.jobId, state: 'abandoned', idempotent: outcome.idempotent,
        marker_ids: (facts.markers ?? []).map((marker) => marker.id), payload_hash: outcome.record.payloadHash,
        abandoned_at: outcome.record.abandonedAt, abandoned_by: outcome.record.abandonedBy, abandon_reason: outcome.record.abandonReason,
        unknown: facts.unknown, retirement_refused: facts.retirement_refused, abandonment_event_seq: outcome.event.seq, note: ABANDONED_NOTE });
      return true;
    }
    const directiveReadback = /^\/api\/silas\/directives\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && directiveReadback !== null) {
      if (!authed(req, res)) return true;
      const requestId = decodeURIComponent(directiveReadback[1] ?? '');
      const record = options.ledger.getDirective(requestId);
      if (record === null) {
        json(res, 404, { error: 'not_found', detail: `no directive request "${requestId}"` });
        return true;
      }
      json(res, 200, {
        request_id: record.requestId,
        job_id: record.jobId,
        state: directiveStateName(record),
        payload_hash: record.payloadHash,
        accepted_at: record.createdAt,
        updated_at: record.updatedAt,
        admission_seq: record.admissionSeq,
        minion_id: record.admissionMinion,
        delivery_seq: record.deliverySeq,
        attempts: record.attempts,
        fail_reason: record.failReason,
        // The contract revision this request carried (owner rule 4); null
        // for a request accepted before work revisions existed.
        request_kind: record.requestKind,
        source_context: record.sourceContext,
        work_revision: record.workRevision,
        authority_epoch: record.authorityEpoch,
        current_authority_epoch: options.ledger.directiveRecoveryEpoch(record.jobId),
        current_approved_authority: options.ledger.directiveCurrentAuthority(record.jobId),
        contract_sha256: record.contractSha256,
        native_target: record.nativeTarget,
        native_binding: record.nativeBinding,
        recovery_checkpoint: record.recoveryCheckpoint,
        recovery_decision: record.recoveryDecision,
        recovery_owner: options.ledger.recoveryOwnerReadback('directive', requestId),
        recovery_subject_sha256: options.ledger.recoverySubject('directive', requestId).snapshotSha256,
        recovery_obligation: options.ledger.recoveryObligation(record.jobId, 'directive', record.requestId),
        ...(record.state === 'retired' ? retirementReadback(record) : {}),
        ...(record.abandonedAt === null ? {} : abandonmentReadback(record)),
        ...(options.closeout === undefined ? {} : { closeout: closeoutReadback(options.closeout, requestId) }),
        states: {
          dispatching:
            'accepted; a dispatch claim was taken before any side effect — native admission not yet recorded (or unknown after a crash)',
          admitted: 'a correlated silas.directive-sent event bound an actual awaited turn; terminal receipt pending',
          settled: 'the correlated job.delivered terminal receipt was recorded',
          failed: 'a durable positive no-effect failure was recorded; resubmit changed work under a new request id',
          retired:
            'control ownership closed after server-verified writer cessation; no delivery and no no-effect outcome is claimed, ' +
            'the work remains unfinished, and continuation requires a fresh authorized request',
          abandoned:
            'the owner closed a request whose producer custody the service could not establish; outcome, native effects and custody stay ' +
            'unknown — no completion, no no-effect and no cessation is claimed',
        },
      });
      return true;
    }
    if (req.method === 'POST' && path === '/api/silas/rebrief') {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const body = await readBody(req);
      const jobId = strField(body, 'job_id');
      const note = strField(body, 'note');
      // Firing-rule provenance (issue #117, g21): stored on the durable
      // request marker BEFORE any worker exists, so the silas.rebrief
      // receipt replays it even across a restart mid-turn. Route- and
      // round-validated like every silas rule intake.
      const ruleField = strictOptStrField(body, 'rule_id');
      const ruleId = parseSilasRouteRuleId('rebrief', ruleField);
      const sourceRoundId = strictOptStrField(body, 'source_round_id');
      if (sourceRoundId !== undefined && ruleId === null) {
        throw new Error('source_round_id must be paired with a rule_id');
      }
      if (ruleId !== null && isVerdictRungRule(ruleId)) {
        if (sourceRoundId === undefined) {
          throw new Error(`rule_id "${ruleId}" consumes a verdict round — source_round_id is required`);
        }
        if (options.ledger.getRound(sourceRoundId)?.jobId !== jobId) {
          throw new Error(`source_round_id "${sourceRoundId}" is not a round of job "${jobId}"`);
        }
      }
      const completionHandoff = completionHandoffField(body);
      const job = options.ledger.getJob(jobId);
      if (job === null) throw new Error(`job "${jobId}" not found`);
      const requestId = strictOptStrField(body, 'request_id');
      // A replay of an already-recorded request must still answer from its own
      // durable record after the lane goes terminal — the id is consumed, and
      // the caller is told what it did. Only a NEW request is refused on a
      // terminal lane (as the directive route does; #493 round 3). The intent
      // call below still arbitrates replay vs changed payload, so this can
      // never launder a conflicting body into a 202.
      const existing = requestId === undefined ? null : options.ledger.getDirective(requestId);
      const replayedRequest = existing !== null && existing.jobId === jobId;
      if (isJobTerminal(job.status) && !replayedRequest) {
        throw new Error(`job "${jobId}" is ${job.status} — terminal lanes are never re-briefed`);
      }
      if (requestId === undefined || options.ledger.getDirective(requestId) === null) {
        if (policyStoppedLane(res, jobId, 're-brief')) return true;
        try { options.wave.assertWriterAdmissible(jobId); }
        catch (error) {
          if (!(error instanceof ReviewInProgressError)) throw error;
          json(res, 409, { error: 'review_in_progress', detail: error.message }); return true;
        }
      }
      let begun;
      try {
        begun = options.ledger.beginRebriefIntent({ jobId, note, holder: 'silas-ops', ...(ownerConfirmed(body) ? { ownerAccepted: true } : {}),
          ...(requestId === undefined ? {} : { requestId }), ...(completionHandoff === undefined ? {} : { handoff: completionHandoff }),
          sourceContext: { ...(ruleId === null ? {} : { ruleId }), ...(sourceRoundId === undefined ? {} : { sourceRoundId }) } });
      } catch (error) {
        if (!(error instanceof LaneWriterConflictError || error instanceof AmbiguousDirectiveError || error instanceof DirectiveConflictError || error instanceof PhaseHandoffConflictError)) throw error;
        json(res, 409, { error: 'writer_conflict', detail: error.message }); return true;
      }
      const intent = begun.record;
      if (!begun.created) {
        json(res, intent.state === 'dispatching' || intent.state === 'admitted' ? 202 : 200,
          { request_id: intent.requestId, job_id: jobId, state: directiveStateName(intent), payload_hash: intent.payloadHash, replay: true });
        return true;
      }
      const release = options.ledger.beginJobAdmission(jobId, `rebrief ${intent.requestId}`);
      const controller = new AbortController();
      directiveControllers.add(controller);
      const run = (async () => {
        await executeAcceptedDirective({ registry: ops.registry, ledger: options.ledger, worktrees: ops.worktrees,
          clearLaneForWriter: (input) => options.wave.clearLaneForWriter(input),
          notifications: ops.notifications, pendingProducerBlockers: options.pendingProducerBlockers, signal: controller.signal,
          ...(options.workerGate === undefined ? {} : { workerGate: options.workerGate }),
          ...(options.retrySettlement === undefined ? {} : { retrySettlement: options.retrySettlement }),
          ...(options.observeBlindTurn === undefined ? {} : { observeBlindTurn: options.observeBlindTurn }),
          ...(options.lessons === undefined ? {} : { lessons: options.lessons }),
          ...(options.childWorkers === undefined ? {} : { parentTools: (agentId: string) => options.childWorkers!.parentTools(agentId) }),
        }, intent.requestId);
      })().catch((error: unknown) => {
        options.ledger.recordDirectiveReconcile({ requestId: intent.requestId, note: String(error) });
      }).finally(() => { release(); directiveControllers.delete(controller); });
      track(run);
      json(res, 202, { request_id: intent.requestId, job_id: jobId, state: intent.state, work_revision: intent.workRevision,
        note: 'accepted rebrief — exact native admission/completion readable via GET /api/silas/directives/{request_id}' });
      return true;
    }
    if (req.method === 'POST' && path === '/api/silas/escalate') {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      const body = await readBody(req);
      const title = strField(body, 'title');
      if (title.length > 500) throw new Error('title exceeds 500 characters');
      const detail = optStrField(body, 'detail');
      if (detail !== undefined && detail.length > 4000) throw new Error('detail exceeds 4000 characters');
      // Firing-rule provenance (issue #117, g21): the named rule whose
      // ladder rung this escalation is (verdict-rung-escalate). Route- and
      // round-validated like every silas rule intake.
      const ruleField = strictOptStrField(body, 'rule_id');
      const ruleId = parseSilasRouteRuleId('escalate', ruleField);
      const sourceRoundId = strictOptStrField(body, 'source_round_id');
      if (sourceRoundId !== undefined && ruleId === null) {
        throw new Error('source_round_id must be paired with a rule_id');
      }
      const jobId = optStrField(body, 'job_id');
      if (jobId !== undefined && options.ledger.getJob(jobId) === null) {
        throw new Error(`job "${jobId}" not found`);
      }
      if (ruleId !== null && isVerdictRungRule(ruleId)) {
        if (sourceRoundId === undefined || jobId === undefined) {
          throw new Error(`rule_id "${ruleId}" consumes a verdict round — source_round_id and job_id are required`);
        }
        if (options.ledger.getRound(sourceRoundId)?.jobId !== jobId) {
          throw new Error(`source_round_id "${sourceRoundId}" is not a round of job "${jobId}"`);
        }
      }
      // Bind the row to the lane's current worker (existing agentId
      // semantics) so a terminal lane's leftover escalation is classified
      // as a closed receipt; no bound worker → unbound and live
      // (unknown historical rows are never guessed; tracked-review A4).
      // Selection is listAgents order, as resolveEscalationAgent documents.
      const boundMinion =
        jobId !== undefined
          ? options.ledger
              .listAgents()
              .find(
                (agent) =>
                  agent.jobId === jobId && agent.role === 'minion' && agent.parentage !== 'child',
              )
          : undefined;
      const notification = ops.notifications.post({
        kind: 'silas.escalation',
        routing: 'action-required',
        severity: 'error',
        title,
        ...(detail !== undefined ? { detail } : {}),
        ...(boundMinion !== undefined ? { agentId: boundMinion.id } : {}),
      });
      options.ledger.appendCustomEvent({
        kind: 'silas.escalated',
        ...(jobId !== undefined ? { jobId } : {}),
        payload: {
          title,
          notification_id: notification.id,
          ...(ruleId !== null ? { rule_id: ruleId } : {}),
          ...(sourceRoundId !== undefined ? { source_round_id: sourceRoundId } : {}),
        },
      });
      json(res, 200, { notification_id: notification.id });
      return true;
    }
    if (req.method === 'GET' && path === '/api/silas/digest') {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      if (ops.digest === undefined) {
        json(res, 503, {
          error: 'silas_digest_not_hosted',
          detail: 'the silas digest computation is not wired on this service',
        });
        return true;
      }
      try {
        const digest = await ops.digest();
        json(res, 200, digest as unknown as Record<string, unknown>);
      } catch (error) {
        options.log?.('error', 'silas digest computation failed', { error: String(error).slice(0, 300) });
        json(res, 500, { error: 'digest_failed', detail: String(error).slice(0, 300) });
      }
      return true;
    }
    if (req.method === 'POST' && path === '/api/silas/provider-recovery/claim') {
      if (!authed(req, res)) return true;
      const ops = silasOpsOr503(res);
      if (ops === null) return true;
      if (ops.providerRecovery === undefined) {
        json(res, 503, {
          error: 'provider_recovery_not_hosted',
          detail: 'the provider-recovery sensor is not wired on this service',
        });
        return true;
      }
      const body = await readBody(req);
      const waitId = strField(body, 'wait_id');
      const by = strField(body, 'by');
      if (by !== 'silas') {
        throw new Error('provider-recovery claims are recorded as silas actions; pass by: "silas"');
      }
      // Owner rules 3/5: a provider continuation is a lane writer too, on
      // the same gate as directives and re-briefs — a current review keeps
      // the branch frozen (409), an obsolete one (material correction
      // pending) is superseded and PROVEN stopped before the claim resumes.
      const waitJobId = options.ledger.getProviderWait(waitId)?.jobId ?? null;
      if (waitJobId !== null) {
        try {
          options.wave.assertWriterAdmissible(waitJobId);
          await options.wave.clearLaneForWriter({ jobId: waitJobId, writer: `provider continuation ${waitId}` });
        } catch (error) {
          if (error instanceof ReviewInProgressError) {
            json(res, 409, { error: 'review_in_progress', detail: error.message, round_ids: error.roundIds });
            return true;
          }
          if (error instanceof ReviewSupersessionUnconfirmedError) {
            json(res, 409, { error: 'review_supersession_unconfirmed', detail: error.message });
            return true;
          }
          throw error;
        }
        // Re-proved in the SAME tick as the claim's durable write (the claim
        // takes no await before `provider.recovery-claimed`, which fences
        // review): a review admitted while the gate awaited refuses here.
        const admittedMeanwhile = options.wave.activeReview(waitJobId);
        if (admittedMeanwhile !== null) {
          json(res, 409, {
            error: 'review_in_progress',
            detail: `job ${waitJobId} came under review while the writer gate waited — retry after the verdict`,
            round_ids: admittedMeanwhile.roundIds,
          });
          return true;
        }
      }
      const result = await ops.providerRecovery.claim(waitId, by);
      json(res, 200, result as Record<string, unknown>);
      return true;
    }
    return false;
  }

  return {
    requestHook(req, res, path): boolean {
      // The /api/jobs namespace belongs to the BOARD api except for the
      // report disposition endpoint this hook adds — claim only that exact
      // shape, or /api/jobs/{id}/status and friends would 404 here.
      const isDisposition = path.startsWith('/api/jobs/') && path.endsWith('/disposition');
      const isProperty = /^\/api\/jobs\/[^/]+\/property-campaigns(?:\/|$)/u.test(path);
      const isOwnerApprovals = path === '/api/owner-approvals' || path.startsWith('/api/owner-approvals/');
      if (!isProperty && !isOwnerApprovals && !path.startsWith('/api/dispatch') && !path.startsWith('/api/silas') && !path.startsWith('/api/pipeline') && path !== '/api/intake' && !path.startsWith('/api/intake/') && path !== '/api/briefing-review' && !path.startsWith('/api/briefing-review/') && !isDisposition) {
        return false;
      }
      const startedAt = Date.now();
      handleApi(req, res, path)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            json(res, 404, { error: 'not_found', path });
          }
        })
        .catch((error: unknown) => {
          const message = redactCreationTokens(String(error instanceof Error ? error.message : error));
          log('error', 'dispatch api handler failed', { path, error: message });
          if (!res.headersSent) json(res, 400, { error: 'bad_request', detail: message });
        });
      res.on('close', () => {
        log('info', 'dispatch request', {
          method: req.method,
          path,
          status: res.statusCode,
          duration_ms: Date.now() - startedAt,
        });
      });
      return true;
    },

    dispose(): void {
      // Abort any in-flight directive/re-brief turns so shutdown cannot
      // stall on a wedged minion session; tracked lanes settle on abort.
      for (const controller of directiveControllers) controller.abort();
      void options.propertyCampaigns?.dispose();
    },
  };
}
