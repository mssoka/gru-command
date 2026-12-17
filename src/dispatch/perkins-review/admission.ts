import { createHash } from 'node:crypto';
import { evidenceReaders } from '../review-source.js';
import {
  checkPrBodyCiCount,
  checkPrBodyCitedTests,
  PR_EVIDENCE_CHECKS,
  PR_EVIDENCE_OPT_OUT,
  prBodyOptsOut,
  rollupFromCiRecord,
} from '../../review-inputs/pr-evidence.js';
import type { SourceMovement } from './artifacts.js';
import {
  FROZEN_CHANGED_FILES_MAX_BYTES,
  FROZEN_HIDDEN_TEXT_FILE,
  FROZEN_CONVENTIONS_MAX_BYTES,
  FROZEN_DIFF_MAX_BYTES,
  FROZEN_MANIFEST_MAX_BYTES,
  FROZEN_SPEC_MAX_BYTES,
  readReviewCheckpointBytes,
  type FrozenReview,
  type FrozenLensPack,
} from './artifacts.js';
import { CI_EVIDENCE_STATES, type CiEvidenceRecord } from '../../review-inputs/ci-evidence.js';
import { REVIEW_EVIDENCE_MAX_FILE_BYTES } from '../../review-inputs/evidence.js';
import { headMovedSinceFreeze } from './whole.js';

/** Admission options (gh-169 P5): `remoteProbeTimeoutMs` bounds the
 * advertised-tip ls-remote so a stalled remote cannot block the service
 * event loop at request time. A probe that exceeds the bound yields a
 * fail-closed, retryable `head-binding` refusal — never a silent pass and
 * never an unbounded stall. Default: 30 seconds. */
export const ADMISSION_REMOTE_PROBE_TIMEOUT_MS = 30_000;

export interface AdmissionPreflightOptions {
  readonly remoteProbeTimeoutMs?: number;
  /** R6-6/R7-4: the ledger's independent round.freeze-manifest sha256
   * receipt. The byte proof is REQUIRED at the built-in admission gate —
   * a missing or malformed receipt refuses (never a silently skipped
   * byte proof), and a whitespace-only rewrite of a semantically
   * identical manifest refuses under frozen-packet:manifest.json. */
  readonly frozenManifestSha256?: string;
  /** True at the built-in gate: the freeze receipt must exist and be a
   * valid sha256 for the manifest bytes to be trusted at all. */
  readonly frozenManifestReceiptRequired?: boolean;
  /** Precomputed ASYNC advertised-tip result (gh-169 R4-6): when supplied,
   * the sync probe is skipped and this outcome is merged into
   * head-binding — the remote lookup never blocks the event loop. */
  readonly precomputedRemoteMovement?: SourceMovement | null;
  /** Issue #635: the pull request's description, read by the freeze's
   * live head probe. When present, its explicit CI check-count claims are
   * compared with the frozen green rollup (`pr-body-ci-count`) and every
   * test it cites next to a quoted name is proven at the frozen head
   * (`pr-body-cited-test`). A mismatch refuses before any lens and is never
   * retryable: the body must be corrected. Absent: no PR body to check (a
   * local pin, or a round with no pull request). */
  readonly prBody?: string;
  /** Issue #635: the head's legacy commit-status count, read by the caller
   * only when the body's count claim exceeds the recorded check runs.
   * Absent or null: unknown, and such a claim is noted, never refused. */
  readonly prStatusCount?: number | null;
  /** Issue #746: the host-resolved lens pack for this round (game) or null
   * (software). A manifest pack disagreeing with the host mode is refused
   * before any spawn; omitted = no mode agreement check (legacy callers). */
  readonly expectedLensPack?: FrozenLensPack | null;
  /** Issue #746: the loaded policy hash this round resolved against; a
   * frozen recovery identity naming a different policy refuses admission
   * with the named mode/lens pack boundary. */
  readonly expectedPolicySha256?: string;
}

/**
 * Admission preflight (gh-169 Stage 4).
 *
 * One host-owned, read-only gate between the freeze and ANY review spawn.
 * It validates the complete frozen packet from its own bytes — never from
 * live sources — and refuses with ONE exhaustive list of precisely named
 * missing inputs before a lead or specialist child can start. A pass
 * proves the packet the reviewer will read is complete, accessible and
 * still head-bound; a refusal aborts the round without spawn.
 *
 * Missing evidence is never a failure here: the CI check requires the
 * record to EXIST and be well-formed (an explicit UNAVAILABLE record is a
 * pass); it is the display/report layer that keeps missing distinct from
 * failed. Only inaccessible/corrupt/unbound material refuses admission.
 */

/** One failed preflight check: a stable named input plus actionable detail. */
export interface AdmissionMissingInput {
  /** Stable machine-readable input name, e.g. `frozen-packet:diff.patch`. */
  readonly input: string;
  /** Actionable detail naming exactly what is missing/inaccessible. */
  readonly detail: string;
  /** Present only on a transient head-binding failure: a git step failed
   * or timed out AND was confirmed stopped. The same request may be
   * re-admitted later; every other refusal needs a person. */
  readonly retryable?: true;
  /** Present only when a git step that would not stop vetoed head binding:
   * the refusal escalates naming its process group, is never retried, and
   * no later check — a branch that turned busy — may mask it (R9-6). */
  readonly cleanupUnconfirmed?: true;
  /** Every unconfirmed process group, structured (never cut with the
   * detail text). Present only with `cleanupUnconfirmed`. */
  readonly processGroups?: readonly number[];
}

/** One executed check (pass or fail); `missing` is the failed subset. */
export interface AdmissionCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string | null;
}

export interface AdmissionPreflightResult {
  readonly checks: readonly AdmissionCheck[];
  readonly missing: readonly AdmissionMissingInput[];
}

/** Typed refusal carrying every named missing input (never just the
 * first). EVERY input NAME always reaches the message (a refusal that
 * truncates a name would hide a missing input from the operator); only
 * per-input DETAIL is elided when the bound demands it. */
export class ReviewAdmissionError extends Error {
  readonly missing: readonly AdmissionMissingInput[];
  /** `note` (e.g. the scheduled automatic retry) follows the bounded list. */
  constructor(missing: readonly AdmissionMissingInput[], note?: string) {
    // Names are stable machine identifiers (bounded set, bounded length):
    // they are never cut. Details are bounded per input and elided as a
    // group when the whole message would overflow — the elision marker
    // says so explicitly instead of silently dropping later inputs.
    const names = missing
      .map((entry) => `[${entry.input}${entry.processGroups === undefined ? '' : ` (unconfirmed process group${entry.processGroups.length === 1 ? '' : 's'} ${entry.processGroups.join(', ')})`}]`)
      .join(' ');
    const detailBudget = 1_400;
    let details = missing.map((entry) => `${entry.input}: ${entry.detail.slice(0, 160)}`).join('; ');
    if (Buffer.byteLength(details, 'utf8') > detailBudget) {
      details = `${details.slice(0, detailBudget)}… (remaining details elided; every missing input name is listed)`;
    }
    super(
      `review admission preflight refused: ${missing.length} missing input(s): ${names} — ${details}${note === undefined ? '' : ` — ${note}`}`,
    );
    this.name = 'ReviewAdmissionError';
    this.missing = missing;
  }
}

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Collapse an arbitrary error into one bounded, newline-free detail line. */
function sanitizeDetail(value: unknown): string {
  return String(value instanceof Error ? value.message : value).replace(/[\r\n]+/gu, ' ').trim().slice(0, 300);
}

/** Full CI-record shape validation (P2/Q2): the admission boundary must
 * not accept a hash-consistent manifest whose record the report layer
 * would dereference blindly. Validates the state AND every persisted
 * field of the frozen `CiEvidenceRecord` contract (typed nullable
 * provenance, arrays with well-formed items, the REQUIRED failure
 * `conclusion`) — an explicit UNAVAILABLE/NOT-MATCHED record with a
 * reason stays a valid MISSING record, never a measured failure. */
function ciRecordShapeProblem(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'the CI record is not an object';
  const record = value as Record<string, unknown>;
  const state = record['state'];
  if (typeof state !== 'string' || !(CI_EVIDENCE_STATES as readonly string[]).includes(state)) {
    return 'unknown state (malformed record)';
  }
  for (const [field, kind] of [
    ['repo', 'string'], ['sha', 'string'], ['observedAt', 'string'], ['sourceKind', 'string'], ['reason', 'string'],
  ] as const) {
    // Q2/P7 (round 3): the persisted contract declares these fields on
    // every record — a hash-consistent manifest that OMITS one is
    // malformed. Null stays permitted (the declared nullable contract);
    // absence does not.
    if (!(field in record)) {
      return `the ${field} field is absent (the frozen CI record contract requires the key, null permitted)`;
    }
    const raw = record[field];
    if (raw !== null && raw !== undefined && typeof raw !== kind) {
      return `the ${field} field is not ${kind === 'string' ? 'a string or null' : kind}`;
    }
  }
  if (!('pr' in record)) return 'the pr field is absent (the frozen CI record contract requires the key, null permitted)';
  if (!('sourceSeq' in record)) return 'the sourceSeq field is absent (the frozen CI record contract requires the key, null permitted)';
  if (record['pr'] !== null && record['pr'] !== undefined &&
    (typeof record['pr'] !== 'number' || !Number.isSafeInteger(record['pr']))) {
    return 'the pr field is not an integer or null';
  }
  if (record['sourceSeq'] !== null && record['sourceSeq'] !== undefined &&
    (typeof record['sourceSeq'] !== 'number' || !Number.isSafeInteger(record['sourceSeq']))) {
    return 'the sourceSeq field is not an integer or null';
  }
  if (!Array.isArray(record['checks'])) return 'the checks field is not an array';
  if (!Array.isArray(record['failures'])) return 'the failures field is not an array';
  for (const [index, check] of record['checks'].entries()) {
    if (typeof check !== 'object' || check === null || typeof (check as Record<string, unknown>)['name'] !== 'string' ||
      (check as Record<string, unknown>)['name'] === '') {
      return `checks[${index}] is malformed (a non-empty name is required)`;
    }
    if (!('url' in (check as Record<string, unknown>))) return `checks[${index}].url is absent (null permitted, omission is not)`;
    const url = (check as Record<string, unknown>)['url'];
    if (url !== undefined && url !== null && typeof url !== 'string') return `checks[${index}].url is malformed`;
  }
  for (const [index, failure] of record['failures'].entries()) {
    const entry = failure as Record<string, unknown>;
    if (typeof failure !== 'object' || failure === null || typeof entry['name'] !== 'string' || entry['name'] === '') {
      return `failures[${index}] is malformed (a non-empty name is required)`;
    }
    if (!('url' in entry)) return `failures[${index}].url is absent (null permitted, omission is not)`;
    const url = entry['url'];
    if (url !== undefined && url !== null && typeof url !== 'string') return `failures[${index}].url is malformed`;
    // The frozen CiEvidenceFailure contract REQUIRES a conclusion — a
    // failure entry without one is malformed, not merely sparse.
    if (typeof entry['conclusion'] !== 'string' || entry['conclusion'] === '') {
      return `failures[${index}].conclusion is required (a non-empty string)`;
    }
  }
  return null;
}

function gameChecklistShapeProblem(value: unknown, targetSha: string): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'the frozen game checklist is not an object';
  const view = value as Record<string, unknown>;
  if (view['version'] !== 1) return 'the frozen game checklist version is not 1';
  if (view['headSha'] !== targetSha) return `the frozen game checklist names head ${String(view['headSha'])}, not the frozen target ${targetSha}`;
  if (view['source'] !== 'plan' && view['source'] !== 'review') return 'the frozen game checklist source is invalid';
  const items = (input: unknown): boolean => Array.isArray(input) && input.length <= 64 && input.every((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
    const item = entry as Record<string, unknown>;
    return typeof item['id'] === 'string' && item['id'] !== '' && typeof item['label'] === 'string' &&
      typeof item['required'] === 'boolean' && typeof item['ownerOnly'] === 'boolean' &&
      typeof item['evidence'] === 'string' && typeof item['state'] === 'string';
  });
  if (!items(view['agentItems']) || !items(view['ownerItems'])) return 'the frozen game checklist items are malformed';
  if (typeof view['changed'] !== 'object' || view['changed'] === null || Array.isArray(view['changed'])) return 'the frozen game checklist changed block is malformed';
  const counts = view['counts'];
  if (typeof counts !== 'object' || counts === null || Array.isArray(counts) ||
    ['agentRequired', 'agentPassed', 'agentFailed', 'agentMissing', 'ownerTotal', 'ownerWaived', 'ownerPending']
      .some((key) => typeof (counts as Record<string, unknown>)[key] !== 'number' ||
        !Number.isSafeInteger((counts as Record<string, unknown>)[key]) || Number((counts as Record<string, unknown>)[key]) < 0)) {
    return 'the frozen game checklist counts are malformed';
  }
  const states = new Set(['planned', 'pending', 'missing', 'passed', 'failed', 'stale', 'waived']);
  const stateOk = (input: unknown): boolean => Array.isArray(input) && input.every((entry) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry) &&
    states.has(String((entry as Record<string, unknown>)['state'])));
  if (!stateOk(view['agentItems']) || !stateOk(view['ownerItems'])) return 'the frozen game checklist item states are malformed';
  const changed = view['changed'] as Record<string, unknown>;
  if (typeof changed['title'] !== 'string' && changed['title'] !== null) return 'the frozen game checklist changed title is malformed';
  if (!Array.isArray(changed['areas']) && changed['areas'] !== undefined) return 'the frozen game checklist changed areas are malformed';
  if (typeof view['blocked'] !== 'boolean') return 'the frozen game checklist blocked flag is malformed';
  return null;
}

/**
 * Validate the complete frozen packet. Every check runs (exhaustive), every
 * read is bounded and read-only, and the returned `missing` list names each
 * inaccessible input precisely. An empty `missing` list is the pass.
 */
export function admissionPreflight(review: FrozenReview, movementRef: string, options?: AdmissionPreflightOptions): AdmissionPreflightResult {
  const checks: AdmissionCheck[] = [];
  const missing: AdmissionMissingInput[] = [];
  const fail = (input: string, detail: string, retryable = false, cleanupVeto: readonly number[] | boolean = false): void => {
    checks.push({ name: input, ok: false, detail: sanitizeDetail(detail) });
    missing.push({
      input, detail: sanitizeDetail(detail),
      ...(retryable ? { retryable: true } : {}),
      ...(cleanupVeto !== false ? { cleanupUnconfirmed: true } : {}),
      ...(Array.isArray(cleanupVeto) && cleanupVeto.length > 0 ? { processGroups: cleanupVeto } : {}),
    });
  };
  const pass = (name: string): void => {
    checks.push({ name, ok: true, detail: null });
  };
  const readFrozen = (relativePath: string, maxBytes: number): Buffer | Error => {
    try {
      return readReviewCheckpointBytes(review.directory, relativePath, maxBytes);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };

  // 1. Head binding: the frozen target is still exactly what was frozen
  //    (local ref, advertised remote tip, HEAD and pristine checkout). The
  //    advertised probe is BOUNDED at admission (P5): a stalled remote
  //    refuses fail-closed within seconds instead of blocking the request.
  // R4-6: with a precomputed ASYNC probe result the sync path skips its
  // own remote lookup entirely; the merged outcome keeps the identical
  // fail-closed semantics.
  // R7-7: every local step runs owned, so a failure can prove it stopped.
  const local = headMovedSinceFreeze(review, movementRef, options?.precomputedRemoteMovement !== undefined
    ? { skipRemoteProbe: true, ownedLocalSteps: true }
    : {
        ownedLocalSteps: true,
        ...(options?.remoteProbeTimeoutMs !== undefined ? { remoteProbeTimeoutMs: options.remoteProbeTimeoutMs } : { remoteProbeTimeoutMs: ADMISSION_REMOTE_PROBE_TIMEOUT_MS }),
      });
  const remote = options?.precomputedRemoteMovement ?? null;
  // R7-6 / #266: EVERY non-null probe outcome is combined, never one picked.
  // A cleanup veto from either probe wins and names every unconfirmed
  // process group (owner decision 2026-10-08); without a veto a real
  // branch move wins over an operational (check-failed) failure; and head
  // binding is transient only when every failing probe is a check-failed
  // that PROVED its git stopped.
  const probes = [local, remote].filter((entry): entry is SourceMovement => entry !== null);
  const vetoes = probes.filter((entry) => entry.cleanupUnconfirmed === true);
  const moves = probes.filter((entry) => entry.cause !== 'check-failed');
  const reported = vetoes.length > 0 ? vetoes : moves.length > 0 ? moves : probes;
  if (probes.length === 0) pass('head-binding');
  else {
    const groups = [...new Set(vetoes.flatMap((entry) => entry.processGroup === undefined ? [] : [entry.processGroup]))];
    // The group ids lead: the detail text is cut downstream, they are not.
    // Each veto's own leading verdict is folded into that one prefix.
    const detail = groups.length > 0
      ? `cleanup unconfirmed: process group${groups.length === 1 ? '' : 's'} ${groups.join(', ')} still running — ${
        reported.map((entry) => `${entry.cause}: ${entry.detail.replace(/^cleanup unconfirmed: process group \d+ still running — /u, '')}`).join('; ')}`
      : reported.map((entry) => `${entry.cause}: ${entry.detail}`).join('; ');
    fail('head-binding', detail,
      vetoes.length === 0 && moves.length === 0 && probes.every((entry) => entry.stopped === true),
      vetoes.length > 0 ? groups : false);
  }

  // 2. Frozen packet completeness: every declared artifact is re-read from
  //    the frozen copy and proven byte-identical to its manifest digest.
  const manifestBytes = readFrozen('manifest.json', FROZEN_MANIFEST_MAX_BYTES);
  if (manifestBytes instanceof Error) {
    fail('frozen-packet:manifest.json', `the frozen manifest cannot be read: ${sanitizeDetail(manifestBytes)}`);
  } else if (options?.frozenManifestReceiptRequired === true &&
    (options.frozenManifestSha256 === undefined || !/^[a-f0-9]{64}$/u.test(options.frozenManifestSha256))) {
    // R7-4: no independent receipt, no trusted bytes — the gate refuses
    // instead of silently dropping the byte proof.
    fail('frozen-packet:manifest.json', 'the ledger freeze receipt (round.freeze-manifest) is missing, malformed or conflicting (duplicate receipts) — the frozen manifest bytes cannot be independently proven');
  } else if (options?.frozenManifestSha256 !== undefined && sha256(manifestBytes) !== options.frozenManifestSha256) {
    // R6-6: byte identity against the independently pinned receipt — a
    // rewritten-but-equivalent manifest is a mutated frozen packet.
    fail('frozen-packet:manifest.json', 'the frozen manifest bytes do not match the ledger-pinned freeze receipt (round.freeze-manifest)');
  } else {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
      if (JSON.stringify(parsed) !== JSON.stringify(review.manifest)) {
        fail('frozen-packet:manifest.json', 'the frozen manifest on disk does not match the in-memory freeze record');
      } else pass('frozen-packet:manifest.json');
    } catch (error) {
      fail('frozen-packet:manifest.json', `the frozen manifest is not parseable: ${sanitizeDetail(error)}`);
    }
  }

  const declaredFiles = [
    { path: 'diff.patch', digest: review.manifest.diffSha256, bound: FROZEN_DIFF_MAX_BYTES, name: 'frozen-packet:diff.patch' },
    { path: 'spec-context.md', digest: review.manifest.specSha256, bound: FROZEN_SPEC_MAX_BYTES, name: 'frozen-packet:spec-context.md' },
    { path: 'project-conventions.md', digest: review.manifest.conventionsSha256, bound: FROZEN_CONVENTIONS_MAX_BYTES, name: 'frozen-packet:project-conventions.md' },
    { path: 'changed-files.json', digest: review.manifest.changedFilesSha256, bound: FROZEN_CHANGED_FILES_MAX_BYTES, name: 'frozen-packet:changed-files.json' },
  ] as const;
  const fileBytes = new Map<string, Buffer | null>();
  for (const declared of declaredFiles) {
    const bytes = readFrozen(declared.path, declared.bound);
    fileBytes.set(declared.path, bytes instanceof Error ? null : bytes);
  }
  // Plain digest-checked artifacts (one check each). The spec context and
  // the changed-file list get richer single checks below — Q3 guarantees
  // EXACTLY ONE verdict per named check, so a digest pass is never later
  // contradicted by a same-name failure.
  for (const declared of declaredFiles) {
    if (declared.path === 'spec-context.md' || declared.path === 'changed-files.json') continue;
    const bytes = fileBytes.get(declared.path) ?? null;
    if (bytes === null) {
      const error = readFrozen(declared.path, declared.bound);
      fail(declared.name, `cannot be read from the frozen packet: ${sanitizeDetail(error instanceof Error ? error : new Error('unreadable'))}`);
    } else if (sha256(bytes) !== declared.digest) {
      fail(declared.name, 'bytes no longer match the digest declared in the frozen manifest');
    } else pass(declared.name);
  }
  // Q1: the changed-file list is a SHAPE-checked packet input, not just a
  // hashed blob — a hash-consistent malformed list refuses admission under
  // its own single name.
  {
    const bytes = fileBytes.get('changed-files.json') ?? null;
    const digest = bytes === null ? null : sha256(bytes);
    if (bytes === null) {
      fail('frozen-packet:changed-files.json', 'cannot be read from the frozen packet');
    } else if (digest !== review.manifest.changedFilesSha256) {
      fail('frozen-packet:changed-files.json', 'bytes no longer match the digest declared in the frozen manifest');
    } else {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const shapeOk = Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string' && entry !== '');
        if (!shapeOk || JSON.stringify(parsed) !== JSON.stringify(review.manifest.changedFiles)) {
          fail('frozen-packet:changed-files.json', 'the frozen changed-file list is malformed or does not match the manifest list');
        } else pass('frozen-packet:changed-files.json');
      } catch (error) {
        fail('frozen-packet:changed-files.json', `the frozen changed-file list is not valid UTF-8 JSON: ${sanitizeDetail(error)}`);
      }
    }
  }
  // The hidden-text list is checked only when the manifest names one: a
  // round with no hidden text (every round frozen before the record
  // existed) has neither the file nor the check.
  const hiddenText = review.manifest.diffHiddenText;
  if (hiddenText !== undefined) {
    const bytes = readFrozen(FROZEN_HIDDEN_TEXT_FILE, FROZEN_CHANGED_FILES_MAX_BYTES);
    const name = `frozen-packet:${FROZEN_HIDDEN_TEXT_FILE}`;
    if (bytes instanceof Error) {
      fail(name, `cannot be read from the frozen packet: ${sanitizeDetail(bytes)}`);
    } else if (sha256(bytes) !== hiddenText.sha256) {
      fail(name, 'bytes no longer match the digest declared in the frozen manifest');
    } else {
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Partial<Record<'files' | 'unlisted' | 'unchecked', unknown>> | null;
        const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
        const files = parsed !== null && Array.isArray(parsed.files) ? parsed.files as readonly unknown[] : null;
        const shapeOk = files !== null && count(parsed!.unlisted) && count(parsed!.unchecked) && files.every((file) => {
          const entry = file as Partial<Record<'path' | 'from' | 'change', unknown>> | null;
          return entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path !== '' &&
            (entry.from === null || typeof entry.from === 'string') &&
            ['added', 'deleted', 'modified', 'renamed', 'copied'].includes(entry.change as string);
        });
        if (!shapeOk || files.length !== hiddenText.listed || parsed!.unlisted !== hiddenText.unlisted || parsed!.unchecked !== hiddenText.unchecked) {
          fail(name, 'the frozen hidden-text list is malformed or does not match the counts in the manifest');
        } else pass(name);
      } catch (error) {
        fail(name, `the frozen hidden-text list is not valid UTF-8 JSON: ${sanitizeDetail(error)}`);
      }
    }
  }

  // Issue #746: a frozen lens pack (game) must have the valid shape and
  // agree with the host-resolved mode/pack; a repo or edited manifest can
  // never self-declare game mode, and a mode/policy change after freeze is
  // refused before any spawn. Software manifests carry no pack.
  const manifestPack = review.manifest.lensPack;
  if (manifestPack !== undefined || options?.expectedLensPack !== undefined) {
    const expected = options?.expectedLensPack ?? null;
    const packProblem = (value: unknown): string | null => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'the frozen lens pack is not an object';
      const pack = value as Record<string, unknown>;
      if (Object.keys(pack).sort().join('\0') !== ['fullLenses', 'id', 'lenses', 'mode', 'noSpecLenses', 'version'].sort().join('\0')) {
        return 'the frozen lens pack keys do not match the required schema';
      }
      if (pack['mode'] !== 'game' || typeof pack['id'] !== 'string' || pack['id'] === '' ||
        !Number.isSafeInteger(pack['version']) || Number(pack['version']) < 1 ||
        !Array.isArray(pack['fullLenses']) || pack['fullLenses'].length > 16 ||
        pack['fullLenses'].some((lens) => typeof lens !== 'string' || lens === '') ||
        !Array.isArray(pack['noSpecLenses']) || pack['noSpecLenses'].some((lens) => typeof lens !== 'string' || lens === '') ||
        typeof pack['lenses'] !== 'object' || pack['lenses'] === null || Array.isArray(pack['lenses']) ||
        Object.values(pack['lenses'] as Record<string, unknown>).some((brief) => typeof brief !== 'string' || brief.trim() === '')) {
        return 'the frozen lens pack is malformed';
      }
      return null;
    };
    const manifestProblem = manifestPack === undefined ? null : packProblem(manifestPack);
    const expectedProblem = expected === null ? null : packProblem(expected);
    if (manifestProblem !== null) fail('lens-pack', manifestProblem);
    else if (expectedProblem !== null) fail('lens-pack', expectedProblem);
    else if (JSON.stringify(manifestPack ?? null) !== JSON.stringify(expected)) {
      fail('lens-pack', 'mode/lens pack changed since freeze — a new review is required (the frozen manifest lens pack disagrees with the host-resolved repository mode and policy)');
    } else if (options?.expectedPolicySha256 !== undefined && review.manifest.recoveryIdentity !== null &&
      review.manifest.recoveryIdentity.policySha256 !== options.expectedPolicySha256) {
      fail('lens-pack', 'mode/lens pack changed since freeze — a new review is required (the frozen policy hash differs from the loaded policy)');
    } else pass('lens-pack');
  }

  // Issue #746: a frozen game checklist must name the exact frozen head and
  // keep a valid bounded shape; a round without one (every software round)
  // skips this check with no extra work.
  if (review.manifest.lensPack?.mode === 'game' && review.manifest.reviewEvidence?.gameChecklist === undefined) {
    fail('frozen-packet:game-checklist', 'a frozen game review packet must carry the frozen game test checklist');
  } else if (review.manifest.reviewEvidence?.gameChecklist !== undefined) {
    const problem = gameChecklistShapeProblem(review.manifest.reviewEvidence.gameChecklist, review.manifest.targetSha);
    if (problem !== null) fail('frozen-packet:game-checklist', problem);
    else pass('frozen-packet:game-checklist');
  }

  const specBytes = fileBytes.get('spec-context.md') ?? null;
  // Q3/P1: digest AND UTF-8 decodability are ONE combined check on the
  // spec file's single name — a digest pass is never contradicted by a
  // later same-name decode failure, and invalid bytes still yield the
  // exhaustive named refusal (never an uncaught exception).
  if (specBytes === null) {
    fail('frozen-packet:spec-context.md', 'cannot be read from the frozen packet');
  } else if (sha256(specBytes) !== review.manifest.specSha256) {
    fail('frozen-packet:spec-context.md', 'bytes no longer match the digest declared in the frozen manifest');
  } else {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(specBytes);
      pass('frozen-packet:spec-context.md');
    } catch (error) {
      fail('frozen-packet:spec-context.md', `the frozen spec context is not valid UTF-8 text: ${sanitizeDetail(error)}`);
    }
  }
  // The decode was already judged inside the combined spec-file check
  // above; here it only derives the dependent section checks (a failure
  // can no longer throw — the bytes proved decodable or the check failed).
  let specText: string | null = null;
  try {
    specText = specBytes === null ? null : new TextDecoder('utf-8', { fatal: true }).decode(specBytes);
  } catch {
    specText = null;
  }
  if (specText !== null) {
    const supplied = review.manifest.specMode === 'supplied';
    // 3. Spec context truth: the declared mode is what the bytes say, and a
    //    supplied spec carries the prompt-visible CI limitation section.
    if (supplied) {
      if (specText.trim() === '' || specText.trimEnd() === 'EXPLICIT NO-SPEC REVIEW') {
        fail('spec-context', 'spec mode is "supplied" but the frozen spec context is empty or carries the no-spec marker');
      } else if (!specText.includes('--- HOST-RECORDED CI EVIDENCE')) {
        fail('spec-context', 'the supplied spec context carries no HOST-RECORDED CI EVIDENCE section (missing evidence must be explicit, never silent)');
      } else pass('spec-context');
      // 4. Verification evidence: embedded record OR the explicit absence
      //    disclosure — silence is the one shape a supplied spec may not
      //    take (missing ≠ verified, but missing must be visible).
      if (!specText.includes('--- HOST-RECORDED VERIFICATION') || !specText.includes('--- END HOST-RECORDED VERIFICATION ---')) {
        fail('verification-evidence', 'the supplied spec context carries no HOST-RECORDED VERIFICATION section (neither recorded evidence nor its explicit UNAVAILABLE disclosure)');
      } else pass('verification-evidence');
    } else {
      if (specText.trimEnd() !== 'EXPLICIT NO-SPEC REVIEW') {
        fail('spec-context', 'spec mode is "explicit-no-spec" but the frozen spec context carries spec bytes');
      } else pass('spec-context');
      pass('verification-evidence');
    }
  } else {
    // The spec file itself already failed; its derived sections cannot be
    // checked — record the dependent checks as failed with the dependency
    // named so the refusal stays exhaustive and precise.
    fail('spec-context', 'not checkable: the frozen spec-context.md is missing, corrupt or not valid UTF-8');
    fail('verification-evidence', 'not checkable: the frozen spec-context.md is missing, corrupt or not valid UTF-8');
  }

  // 5. Exact-target CI record: present and well-formed IN FULL SHAPE. An explicit
  //    UNAVAILABLE/NOT-MATCHED record PASSES (missing evidence is a
  //    disclosed limitation, never an admission failure); a bound
  //    green/pending/failed record must name the frozen head.
  const ciRecord: unknown = review.manifest.reviewEvidence?.ci ?? null;
  const ciShapeProblem = ciRecord === null ? null : ciRecordShapeProblem(ciRecord);
  if (ciRecord === null) {
    fail('ci-evidence', 'no exact-target CI record froze with the packet; arm the review through the supported review-inputs handoff so the CI state (or its explicit UNAVAILABLE limitation) is frozen and visible');
  } else if (ciShapeProblem !== null) {
    fail('ci-evidence', `the frozen CI record is malformed: ${ciShapeProblem}`);
  } else {
    // Shape proven by ciRecordShapeProblem above; the cast only restores
    // the narrowed view the validator guarantees.
    const ci = ciRecord as CiEvidenceRecord;
    if (ci.state === 'green' || ci.state === 'pending' || ci.state === 'failed') {
      if (ci.sha !== review.manifest.targetSha) {
        fail('ci-evidence', `the bound CI record names sha ${ci.sha ?? 'none'}, not the frozen target ${review.manifest.targetSha}`);
      } else if (ci.repo === null) {
        fail('ci-evidence', 'the bound CI record is not repository-bound');
      } else pass('ci-evidence');
    } else if (typeof ci.reason !== 'string' || ci.reason.trim() === '') {
      fail('ci-evidence', `the ${ci.state} CI record carries no reason`);
    } else pass('ci-evidence');
  }

  // 6. Private evidence attachments: every declared attachment is readable
  //    from the frozen copy, correctly sized and hash-identical.
  const attachments = review.manifest.reviewEvidence?.attachments ?? [];
  if (attachments.length === 0) pass('evidence:none-declared');
  for (const attachment of attachments) {
    const bytes = readFrozen(attachment.frozenFile, REVIEW_EVIDENCE_MAX_FILE_BYTES);
    if (bytes instanceof Error) {
      fail(`evidence:${attachment.id}`, `frozen evidence ${attachment.frozenFile} cannot be read: ${sanitizeDetail(bytes)}`);
    } else if (bytes.length !== attachment.bytes || sha256(bytes) !== attachment.sha256) {
      fail(`evidence:${attachment.id}`, `frozen evidence ${attachment.frozenFile} no longer matches its frozen size/hash receipt`);
    } else pass(`evidence:${attachment.id}`);
  }

  // 7. PR-body evidence (issue #635): the description's claims that have a
  //    recorded source of truth — the CI check count (the frozen green
  //    rollup) and the cited tests (the frozen head's tree). Read-only and
  //    bounded. A finding is never retryable (only an edited body changes
  //    it) and its detail leads with the opt-out marker and the body line;
  //    an operational git failure or the opt-out marker passes the check
  //    with a "not checked" detail, never a refusal.
  if (options?.prBody !== undefined) {
    const { repoPath, targetSha } = review.manifest;
    const note = (name: string, detail: string): void => {
      checks.push({ name, ok: true, detail: sanitizeDetail(`not checked: ${detail}`) });
    };
    if (prBodyOptsOut(options.prBody)) {
      for (const name of PR_EVIDENCE_CHECKS) note(name, `the PR body carries ${PR_EVIDENCE_OPT_OUT}`);
    } else {
      const refusal = (found: readonly { readonly detail: string }[]): string =>
        `a false positive? add ${PR_EVIDENCE_OPT_OUT} to the PR body — ${found.map((finding) => finding.detail).join('; ')}`;
      const count = checkPrBodyCiCount({
        body: options.prBody,
        rollup: rollupFromCiRecord(review.manifest.reviewEvidence?.ci ?? null, targetSha),
        head: targetSha,
        statuses: options.prStatusCount ?? null,
      });
      if (count.findings.length > 0) fail('pr-body-ci-count', refusal(count.findings));
      else if (count.notes.length > 0) note('pr-body-ci-count', count.notes.join('; '));
      else pass('pr-body-ci-count');
      // Git reads share one time budget: past it, citations are noted.
      const readers = evidenceReaders(repoPath, targetSha);
      const cited = checkPrBodyCitedTests({
        body: options.prBody,
        readFile: readers.readFile,
        findFiles: readers.findFiles,
        head: targetSha,
      });
      if (cited.findings.length > 0) fail('pr-body-cited-test', refusal(cited.findings));
      else if (cited.notes.length > 0) note('pr-body-cited-test', cited.notes.join('; '));
      else pass('pr-body-cited-test');
    }
  }

  return { checks, missing };
}
