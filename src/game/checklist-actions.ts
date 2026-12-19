import type { EventRecord } from '../ledger/api.js';
import type { WorktreeManifest } from '../worktrees/manifest.js';
import { parseGitHubPrUrl } from '../dispatch/github-poll.js';
import { parseGitLabMrLink } from '../dispatch/review-path.js';
import {
  CI_BRANCH_STATE_EVENT,
  CI_FAILED_EVENT,
  CI_GREEN_EVENT,
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  renderRecordedCiEvidence,
} from '../review-inputs/ci-evidence.js';
import { renderRecordedVerification } from '../verify/evidence.js';
import { findMedia } from '../media/store.js';
import {
  assertChecklistEventSize,
  CHECKLIST_EVIDENCE_NOTE_MAX,
  CHECKLIST_WAIVER_REASON_MAX,
  GameChecklistError,
  JOB_TEST_CHECKLIST_EVIDENCE_EVENT,
  JOB_TEST_CHECKLIST_WAIVER_EVENT,
  checklistEventSetFromLedger,
  checklistItemDefinition,
  newestChecklistRecords,
  parseChecklistEvent,
  type TestChecklistEvidencePayload,
  type TestChecklistItem,
  type TestChecklistWaiverPayload,
} from './checklist.js';

interface ChecklistActionLedger {
  latestJobEvent(jobId: string, kind: string): EventRecord | null;
  listJobEventsByKinds(jobId: string, kinds: readonly string[], opts?: { limit?: number; beforeSeq?: number }): readonly EventRecord[];
  iterateJobVerificationCompleted(jobId: string, pageSize?: number): Generator<EventRecord, void, void>;
  latestEventByPayloadField(kind: string, field: string, value: string): EventRecord | null;
  appendCustomEvent(fields: { kind: string; jobId?: string | null; payload?: unknown }): unknown;
}

export interface ChecklistJobFacts {
  readonly id: string;
  readonly repo: string;
  readonly prUrl: string | null;
}

export interface RecordEvidenceInput {
  readonly ledger: ChecklistActionLedger;
  readonly job: ChecklistJobFacts;
  readonly manifest: WorktreeManifest;
  readonly jobScopes: readonly string[];
  readonly headSha: string;
  readonly itemId: string;
  readonly runId?: string;
  readonly mediaId?: string;
  readonly url?: string;
  readonly note?: string;
  /** Optional caller-declared kind/scope (the route accepts them); when
   * present they must match the item's configured evidence exactly. */
  readonly declaredKind?: string;
  readonly declaredVerifyScope?: string;
}

export interface RecordEvidenceResult {
  readonly event: unknown;
  readonly payload: TestChecklistEvidencePayload;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || [...value].length > max || /\p{Cc}/u.test(value)) {
    throw new GameChecklistError('bad_request', `${field} must be a non-empty single-line string of at most ${max} characters`, 400);
  }
  return value.trim();
}

function boundVerification(
  ledger: ChecklistActionLedger,
  jobId: string,
  headSha: string,
  scope: string,
): { readonly event: EventRecord; readonly ok: boolean; readonly runId: string } | null {
  // Newest completed run of this scope at this head governs: a newer dirty or
  // lane-moved run is NOT skipped in favour of an older clean one.
  for (const event of ledger.iterateJobVerificationCompleted(jobId)) {
    const payload = typeof event.payload === 'object' && event.payload !== null && !Array.isArray(event.payload)
      ? event.payload as Record<string, unknown> : null;
    if (payload === null || payload['scope'] !== scope || payload['sha'] !== headSha) continue;
    if (payload['tracked_dirty'] === true || payload['lane_moved'] === true) return null;
    if (renderRecordedVerification(event, headSha) === null) return null;
    const runId = typeof payload['run_id'] === 'string' ? payload['run_id'] : null;
    if (runId === null || runId === '') return null;
    return { event, ok: payload['ok'] === true, runId };
  }
  return null;
}

function deriveCi(
  ledger: ChecklistActionLedger,
  job: ChecklistJobFacts,
  headSha: string,
): { readonly outcome: 'passed' | 'failed'; readonly note?: string } | null {
  const prUrl = job.prUrl;
  const gh = prUrl === null ? null : parseGitHubPrUrl(prUrl);
  const gl = prUrl === null ? null : parseGitLabMrLink(prUrl);
  let gitlabMr: { host: string; project: string; iid: number; event: EventRecord } | undefined;
  if (gl !== null && gl.kind === 'supported') {
    const observed = ledger.latestJobEvent(job.id, GITLAB_MR_OBSERVED_EVENT);
    const failed = ledger.latestJobEvent(job.id, GITLAB_MR_READ_FAILED_EVENT);
    const newest = observed === null ? failed : failed === null || observed.seq > failed.seq ? observed : failed;
    if (newest !== null) gitlabMr = { host: gl.host, project: gl.project, iid: gl.iid, event: newest };
  }
  const result = renderRecordedCiEvidence({
    events: {
      branchState: ledger.latestJobEvent(job.id, CI_BRANCH_STATE_EVENT),
      ciGreen: ledger.latestJobEvent(job.id, CI_GREEN_EVENT),
      ciFailed: ledger.latestJobEvent(job.id, CI_FAILED_EVENT),
    },
    targetSha: headSha,
    expectedRepo: gh === null ? null : `${gh.owner}/${gh.repo}`,
    expectedPr: gh === null ? null : gh.number,
    ...(gitlabMr === undefined ? {} : { gitlabMr }),
  });
  if (result.record.state === 'green') return { outcome: 'passed' };
  if (result.record.state === 'failed') return { outcome: 'failed', note: 'CI failed at this head' };
  return null;
}

function emit(
  ledger: ChecklistActionLedger,
  kind: string,
  jobId: string,
  payload: unknown,
): unknown {
  assertChecklistEventSize(payload, 'test checklist record');
  return ledger.appendCustomEvent({ kind, jobId, payload });
}

/** The fields of a check the host needs to bind its evidence. */
export interface HostBindableItem {
  readonly id: string;
  readonly ownerOnly: boolean;
  readonly evidence: string;
  readonly verifyScope?: string;
}

/** Bind `ci` and `verify:<scope>` checks' evidence from the ledger records
 * GC already holds (#749 review): the newest clean verification run of the
 * scope at this head, and for `ci` the recorded CI result at this head, else
 * a clean run of the scope named `full`. Nothing is asked of the lane. A
 * record is appended only when it differs from the item's newest evidence at
 * this head, so calling this at every freeze and gate check adds nothing
 * when the facts did not change. Owner, capture, link and note checks are
 * never bound here. Returns what it recorded. */
export function bindHostChecklistEvidence(input: {
  readonly ledger: ChecklistActionLedger;
  readonly job: ChecklistJobFacts;
  readonly headSha: string;
  readonly items: readonly HostBindableItem[];
}): readonly TestChecklistEvidencePayload[] {
  const { ledger, job, headSha } = input;
  const candidates = input.items.filter((item) => !item.ownerOnly && (item.evidence === 'ci' || item.evidence.startsWith('verify:')));
  if (candidates.length === 0) return [];
  const { newestEvidence } = newestChecklistRecords(ledger, job.id, candidates.map((item) => item.id));
  let ci: ReturnType<typeof deriveCi> | undefined;
  const recorded: TestChecklistEvidencePayload[] = [];
  for (const item of candidates) {
    let payload: TestChecklistEvidencePayload | null = null;
    if (item.evidence.startsWith('verify:')) {
      const scope = item.verifyScope ?? item.evidence.slice('verify:'.length);
      const run = boundVerification(ledger, job.id, headSha, scope);
      if (run !== null) {
        payload = { itemId: item.id, kind: 'verify', verifyScope: scope, runId: run.runId, outcome: run.ok ? 'passed' : 'failed', headSha, actor: 'host' };
      }
    } else {
      if (ci === undefined) ci = deriveCi(ledger, job, headSha);
      if (ci !== null) {
        payload = { itemId: item.id, kind: 'ci', outcome: ci.outcome, headSha, actor: 'host', ...(ci.note === undefined ? {} : { note: ci.note }) };
      } else {
        const run = boundVerification(ledger, job.id, headSha, 'full');
        if (run !== null) {
          payload = { itemId: item.id, kind: 'ci', runId: run.runId, outcome: run.ok ? 'passed' : 'failed', headSha, actor: 'host' };
        }
      }
    }
    if (payload === null) continue;
    const prior = newestEvidence.get(item.id)?.payload;
    if (prior !== undefined && prior.headSha === headSha && prior.kind === payload.kind && prior.outcome === payload.outcome &&
      (prior.runId ?? null) === (payload.runId ?? null) && (prior.verifyScope ?? null) === (payload.verifyScope ?? null)) continue;
    emit(ledger, JOB_TEST_CHECKLIST_EVIDENCE_EVENT, job.id, payload);
    recorded.push(payload);
  }
  return recorded;
}

/** Validate one lane-reported evidence pointer against the real ledger
 * records and record it as `job.test-checklist.evidence`. The worker never
 * supplies an outcome: GC derives it from the bound verification / CI /
 * capture record (or accepts a bounded link/note). Owner-only checks are
 * refused by name. */
export function recordChecklistEvidence(input: RecordEvidenceInput): RecordEvidenceResult {
  const { ledger, job } = input;
  const headSha = input.headSha.trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(headSha)) {
    throw new GameChecklistError('bad_request', 'head_sha must be the full lowercase commit sha of your lane HEAD', 400);
  }
  const events = checklistEventSetFromLedger(ledger, job.id, { requireChecklist: true })!;
  const checklist = events.checklist;
  // Evidence may be recorded at any lane head: the gate re-evaluates the
  // frozen item definitions against live evidence and requires each record's
  // head to match the head being reviewed. A newer head is never refused.
  // A check the latest checklist does not list yet (a fix round that touched
  // new paths) is defined by the lane manifest or the generic resource.
  const item = checklist.items.find((candidate) => candidate.id === input.itemId) ??
    checklistItemDefinition(input.manifest, input.itemId);
  if (item === null) {
    throw new GameChecklistError(
      'checklist_unknown_item',
      `job "${job.id}"'s test checklist has no item "${input.itemId}", and neither the lane's .gru-command/worktree.toml [[test_check]] items nor GC's generic checks define it`,
      404,
    );
  }
  if (item.ownerOnly) {
    throw new GameChecklistError(
      'owner_only_item',
      `test check "${item.id}" (${item.label}) is an owner check: an agent cannot tick it; the owner waives it on the board`,
      403,
    );
  }
  const expectedKind = item.evidence.startsWith('verify:') ? 'verify' : item.evidence;
  const expectedScope = item.verifyScope ?? (item.evidence.startsWith('verify:') ? item.evidence.slice('verify:'.length) : undefined);
  if (input.declaredKind !== undefined && input.declaredKind !== expectedKind) {
    throw new GameChecklistError(
      'bad_request',
      `test check "${item.id}" requires evidence kind "${expectedKind}", not "${input.declaredKind}"`,
      400,
    );
  }
  if (input.declaredVerifyScope !== undefined && input.declaredVerifyScope !== expectedScope) {
    throw new GameChecklistError(
      'bad_request',
      `test check "${item.id}" requires verify scope "${expectedScope ?? '(none)'}", not "${input.declaredVerifyScope}"`,
      400,
    );
  }
  const runId = optionalString(input.runId, 'run_id', 120);
  const mediaId = optionalString(input.mediaId, 'media_id', 120);
  const url = optionalString(input.url, 'url', 2_000);
  const note = optionalString(input.note, 'note', CHECKLIST_EVIDENCE_NOTE_MAX);
  let payload: TestChecklistEvidencePayload;
  if (item.evidence.startsWith('verify:')) {
    const scope = item.verifyScope ?? item.evidence.slice('verify:'.length);
    if (!Object.hasOwn(input.manifest.verify, scope) && !input.jobScopes.includes(scope)) {
      throw new GameChecklistError(
        'verify_scope_undeclared',
        `test check "${item.id}" requires verify scope "${scope}", which neither ${'.gru-command/worktree.toml'} [verify] nor job "${job.id}" declares`,
        409,
      );
    }
    const run = boundVerification(ledger, job.id, headSha, scope);
    if (run === null) {
      throw new GameChecklistError(
        'evidence_unbound',
        `no clean bound verification run of scope "${scope}" is recorded for job "${job.id}" at head ${headSha} (not moved, not dirty, complete receipt)`,
        409,
      );
    }
    if (runId !== undefined && runId !== run.runId) {
      throw new GameChecklistError(
        'evidence_run_mismatch',
        `run_id "${runId}" does not match the bound verification run "${run.runId}" for scope "${scope}" at this head`,
        409,
      );
    }
    payload = {
      itemId: item.id, kind: 'verify', verifyScope: scope, runId: run.runId,
      outcome: run.ok ? 'passed' : 'failed', headSha, actor: 'worker',
      ...(note === undefined ? {} : { note }),
    };
  } else if (item.evidence === 'ci') {
    const ci = deriveCi(ledger, job, headSha);
    if (ci !== null) {
      payload = {
        itemId: item.id, kind: 'ci', outcome: ci.outcome, headSha, actor: 'worker',
        ...(ci.note === undefined ? {} : { note: ci.note }),
      };
    } else {
      // The generic full check accepts the repository's own full verify run
      // as its other half (verify/CI), only when that scope is declared.
      const hasFull = Object.hasOwn(input.manifest.verify, 'full') || input.jobScopes.includes('full');
      const run = hasFull ? boundVerification(ledger, job.id, headSha, 'full') : null;
      if (run === null) {
        throw new GameChecklistError(
          'evidence_unbound',
          `test check "${item.id}" needs a bound CI result at head ${headSha} (or a clean full verify run when [verify] full is declared); neither is recorded`,
          409,
        );
      }
      if (runId !== undefined && runId !== run.runId) {
        throw new GameChecklistError(
          'evidence_run_mismatch',
          `run_id "${runId}" does not match the bound full verification run "${run.runId}" at this head`,
          409,
        );
      }
      payload = {
        itemId: item.id, kind: 'ci', runId: run.runId, outcome: run.ok ? 'passed' : 'failed', headSha, actor: 'worker',
        ...(note === undefined ? {} : { note }),
      };
    }
  } else if (item.evidence === 'capture') {
    if (mediaId === undefined) {
      throw new GameChecklistError('bad_request', `test check "${item.id}" requires media_id from a capture bound to this head`, 400);
    }
    const media = findMedia(ledger, mediaId);
    if (media === null) {
      throw new GameChecklistError('evidence_unbound', `capture "${mediaId}" is not recorded`, 409);
    }
    if (media.jobId !== job.id || media.headSha !== headSha) {
      throw new GameChecklistError(
        'evidence_unbound',
        `capture "${mediaId}" belongs to job ${media.jobId} at head ${media.headSha}, not job "${job.id}" at head ${headSha}`,
        409,
      );
    }
    payload = {
      itemId: item.id, kind: 'capture', mediaId: media.id, outcome: 'passed', headSha, actor: 'worker',
      ...(note === undefined ? {} : { note }),
    };
  } else if (item.evidence === 'link') {
    if (url === undefined) {
      throw new GameChecklistError('bad_request', `test check "${item.id}" requires a http(s) url`, 400);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new GameChecklistError('bad_request', `test check "${item.id}" link must be a valid http(s) URL`, 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GameChecklistError('bad_request', `test check "${item.id}" link must be http or https, not ${parsed.protocol}`, 400);
    }
    payload = {
      itemId: item.id, kind: 'link', url, outcome: 'passed', headSha, actor: 'worker',
      ...(note === undefined ? {} : { note }),
    };
  } else {
    if (note === undefined) {
      throw new GameChecklistError('bad_request', `test check "${item.id}" requires a bounded note`, 400);
    }
    payload = { itemId: item.id, kind: 'note', note, outcome: 'passed', headSha, actor: 'worker' };
  }
  const event = emit(ledger, JOB_TEST_CHECKLIST_EVIDENCE_EVENT, job.id, payload);
  return { event, payload };
}

/** The reviewed checklist's owner-only item an owner record is for (#749
 * review): the planned list is refused, since a waiver or tick covers the
 * reviewed commit it names and nothing else. */
function ownerRecordTarget(
  ledger: ChecklistActionLedger, jobId: string, itemId: string, notOwner: { readonly code: string; readonly detail: string },
): { readonly item: TestChecklistItem; readonly headSha: string } {
  const events = checklistEventSetFromLedger(ledger, jobId, { requireChecklist: true })!;
  const item: TestChecklistItem | undefined = events.checklist.items.find((candidate) => candidate.id === itemId);
  if (item === undefined) {
    throw new GameChecklistError('checklist_unknown_item', `job "${jobId}"'s test checklist has no item "${itemId}"`, 404);
  }
  if (!item.ownerOnly) {
    throw new GameChecklistError(notOwner.code, `test check "${item.id}" is an agent check: ${notOwner.detail}`, 409);
  }
  if (events.checklist.source !== 'review' || events.checklist.headSha === null) {
    throw new GameChecklistError(
      'checklist_not_frozen',
      `job "${jobId}"'s test checklist is still the planned one: owner checks are ticked or waived for a reviewed commit, once the review freezes the checklist`,
      409,
    );
  }
  return { item, headSha: events.checklist.headSha };
}

/** Record an owner waiver for one owner-only check of the reviewed commit. A
 * non-owner item, an unknown item, a planned list or an empty reason refuses
 * loud; the waiver never reads as a pass. */
export function recordChecklistWaiver(input: {
  readonly ledger: ChecklistActionLedger;
  readonly jobId: string;
  readonly itemId: string;
  readonly reason: string;
}): { readonly event: unknown; readonly payload: TestChecklistWaiverPayload } {
  const { item, headSha } = ownerRecordTarget(input.ledger, input.jobId, input.itemId, {
    code: 'waiver_not_owner_item',
    detail: 'only owner checks can be waived (the worker records evidence for agent checks)',
  });
  if (typeof input.reason !== 'string' || input.reason.trim() === '' || [...input.reason.trim()].length > CHECKLIST_WAIVER_REASON_MAX || /\p{Cc}/u.test(input.reason)) {
    throw new GameChecklistError('bad_request', `a waiver needs a non-empty single-line reason of at most ${CHECKLIST_WAIVER_REASON_MAX} characters`, 400);
  }
  const payload: TestChecklistWaiverPayload = {
    itemId: item.id, reason: input.reason.trim(), headSha, actor: 'owner',
  };
  const event = emit(input.ledger, JOB_TEST_CHECKLIST_WAIVER_EVENT, input.jobId, payload);
  return { event, payload };
}

/** #749 review (#6): record that the owner checked one owner-only check of
 * the reviewed commit (played it, looked, listened). It reads as "checked by
 * you" for that commit only, and releases an automatic merge held on it. */
export function recordChecklistOwnerDone(input: {
  readonly ledger: ChecklistActionLedger;
  readonly jobId: string;
  readonly itemId: string;
}): { readonly event: unknown; readonly payload: TestChecklistWaiverPayload } {
  const { item, headSha } = ownerRecordTarget(input.ledger, input.jobId, input.itemId, {
    code: 'done_not_owner_item',
    detail: 'only owner checks are ticked by the owner (the worker records evidence for agent checks)',
  });
  const payload: TestChecklistWaiverPayload = { itemId: item.id, reason: '', headSha, actor: 'owner', decision: 'done' };
  const event = emit(input.ledger, JOB_TEST_CHECKLIST_WAIVER_EVENT, input.jobId, payload);
  return { event, payload };
}

/** Re-exported for the freeze path and tests that parse a stored event. */
export { parseChecklistEvent };
