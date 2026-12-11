import { createHash } from 'node:crypto';
import type { LogLevel } from '../logger.js';

/**
 * Non-generation quota READINESS adapters for the owner-approved
 * multi-provider scope (multi-provider-approved-overlay.md, 2026-09-28):
 *
 * - openai-codex: GET https://chatgpt.com/backend-api/wham/usage through the
 *   EXISTING Pi OAuth credential resolver (source-traced contract; no new
 *   auth/refresh framework, no scope expansion, no API-key billing route).
 * - native Claude (claude.ai Pro OAuth): GET
 *   https://api.anthropic.com/api/oauth/usage through the ACTUAL selected
 *   native store/platform/context (injected resolver — no hardcoded
 *   account, home directory, or keychain discovery; never another
 *   provider's key).
 *
 * ZERO generation for both. A failed/unusable metadata read NEVER falls back
 * to a generation probe (that path exists only for the bounded GLM
 * fallback, which the overlay keeps DISABLED in production via config).
 * Metadata is authoritative ONLY for the matching temporary QUOTA blocker:
 * auth/permission/billing/unsupported-contract failures classify to
 * owner-controlled; null/unknown/exhausted/contradictory data fails closed.
 * Reset timestamps are SCHEDULING HINTS, never recovery proof. Reads are
 * side-effect free: no credits/billing/extra-usage/notification mutation,
 * no tokens in argv/logs (credential material stays inside the injected
 * resolver and is reduced to a truncated sha256 fingerprint).
 */

/** One non-generation usage read, shared with the sensor's probe vocabulary. */
export type MetadataReadOutcome =
  | { readonly kind: 'available'; readonly evidence: Record<string, unknown>; readonly retryAfterMs: null }
  | { readonly kind: 'exhausted'; readonly retryAfterMs: number | null; readonly detail: string }
  | {
      readonly kind: 'owner-controlled';
      readonly reason: 'authentication' | 'permission' | 'billing' | 'unsupported-contract';
      /** Set on an `unsupported-contract` body read (#610): key names only. */
      readonly diagnostic?: UnsupportedContractDiagnostic;
    }
  | { readonly kind: 'read-failed'; readonly reason: string; readonly retryAfterMs: number | null };

/** Credentials injected per adapter — fakes in tests; production wires the
 * existing Pi OAuth resolver (codex) and the native selected OAuth
 * platform/store/context (claude). Adapters never discover credentials. */
export interface MetadataCredential {
  /** Authorization header VALUE (never logged, never persisted). */
  readonly authorization: string;
  /** Non-secret identity the response account must match (binding). */
  readonly accountBinding: string;
}

export interface MetadataFetchPort {
  /** ONE bounded GET; no redirects followed, TLS verified, no retries.
   * `extraHeaders` carries the credential-claim-derived request binding
   * (Codex: ChatGPT-Account-Id from the snapshot's own JWT claim) — never
   * secrets beyond the already-authorized authorization header. */
  get(input: {
    readonly url: string;
    readonly authorization: string;
    readonly accept: string;
    readonly timeoutMs: number;
    readonly extraHeaders?: Readonly<Record<string, string>>;
  }): Promise<{ readonly status: number; readonly body: string }>;
}

export interface MetadataRouteBinding {
  readonly provider: string;
  readonly model: string;
  readonly endpoint: string;
  readonly credentialFingerprint: string;
}

/** Fixed non-generation metadata endpoints (single source for the
 * adapters and the composition wiring). */
export const CODEX_METADATA_ENDPOINT = 'https://chatgpt.com/backend-api/wham/usage';
export const CLAUDE_METADATA_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';

/** Conservative finite read timeout (well under the tick cadence). */
export const METADATA_READ_TIMEOUT_MS = 15_000;

/** Truncated sha256 — the only credential-derived value ever persisted. */
export function metadataFingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

// ------------------------------------------------------------------
// Codex (openai-codex) — wham/usage contract (source-traced)
// ------------------------------------------------------------------

/** Strict shape of the traced wham/usage response (2026-09-28 capture +
 * codex-rate-limit-source.rs). Optional fields interpreted ONLY when the
 * contract defines them; anything else is unsupported-contract (fail
 * closed). */
interface CodexWindow {
  readonly used_percent: number;
  readonly limit_window_seconds: number;
  readonly reset_after_seconds: number;
  readonly reset_at: number;
}
interface CodexUsageBody {
  readonly rateLimit: {
    readonly allowed: boolean;
    readonly limit_reached: boolean;
    readonly primary_window: CodexWindow | null;
    readonly secondary_window?: CodexWindow | null;
  };
}

/** Validate the codex body STRICTLY. Returns null for any deviation.
 *
 * Optional buckets (`codeReviewRateLimit`, non-empty `additionalRateLimits`)
 * carry model/feature coverage we cannot establish from the traced
 * contract, so a NON-EMPTY/NON-NULL value fails the read closed (r4
 * finding 5: unknown optional data must never read as 'available'). The
 * traced live response carries both as null/empty. */
export function validateCodexUsageBody(raw: string): CodexUsageBody | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const root = parsed as Record<string, unknown>;
  const rateLimit = root['rateLimit'];
  if (typeof rateLimit !== 'object' || rateLimit === null) return null;
  const rl = rateLimit as Record<string, unknown>;
  if (typeof rl['allowed'] !== 'boolean') return null;
  if (typeof rl['limit_reached'] !== 'boolean') return null;
  const primary = rl['primary_window'];
  const windows: CodexWindow[] = [];
  if (primary !== null) {
    const w = validateCodexWindow(primary);
    if (w === null) return null;
    windows.push(w);
  }
  const secondary = rl['secondary_window'];
  if (secondary !== undefined && secondary !== null) {
    const w = validateCodexWindow(secondary);
    if (w === null) return null;
    windows.push(w);
  }
  if (primary === null && (secondary === undefined || secondary === null)) {
    // No windows at all: unknown, not unlimited.
    return null;
  }
  const codeReview = root['codeReviewRateLimit'];
  if (codeReview !== undefined && codeReview !== null) {
    // A code-review bucket exists; its coverage of normal route models is
    // not established — unsupported, fail closed.
    return null;
  }
  const additional = root['additionalRateLimits'];
  if (additional !== undefined && additional !== null) {
    if (!Array.isArray(additional)) return null;
    if (additional.length > 0) {
      // Additional (model-specific) limits are present but their element
      // contract is not established from the traced source — fail closed.
      return null;
    }
  }
  return {
    rateLimit: {
      allowed: rl['allowed'],
      limit_reached: rl['limit_reached'],
      primary_window: primary === null ? null : (validateCodexWindow(primary) as CodexWindow),
      secondary_window: secondary === undefined ? null : (secondary === null ? null : validateCodexWindow(secondary)),
    },
  };
}

function validateCodexWindow(value: unknown): CodexWindow | null {
  if (typeof value !== 'object' || value === null) return null;
  const w = value as Record<string, unknown>;
  if (
    typeof w['used_percent'] !== 'number' ||
    typeof w['limit_window_seconds'] !== 'number' ||
    typeof w['reset_after_seconds'] !== 'number' ||
    typeof w['reset_at'] !== 'number'
  ) {
    return null;
  }
  return {
    used_percent: w['used_percent'],
    limit_window_seconds: w['limit_window_seconds'],
    reset_after_seconds: w['reset_after_seconds'],
    reset_at: w['reset_at'],
  };
}

/** Map a validated codex body to a readiness outcome. */
export function codexUsageOutcome(body: CodexUsageBody): MetadataReadOutcome {
  if (body.rateLimit.limit_reached || body.rateLimit.allowed !== true) {
    const reset = earliestResetSeconds([body.rateLimit.primary_window, body.rateLimit.secondary_window ?? null]);
    return {
      kind: 'exhausted',
      retryAfterMs: reset === null ? null : Math.max(0, reset * 1000 - Date.now()),
      detail: 'codex usage window limit reached',
    };
  }
  // Available — but only evidence, never a capacity promise for all work.
  const primary = body.rateLimit.primary_window;
  return {
    kind: 'available',
    retryAfterMs: null,
    evidence: {
      adapter: 'codex-wham-usage',
      allowed: body.rateLimit.allowed,
      limit_reached: body.rateLimit.limit_reached,
      primary_used_percent: primary === null ? null : primary.used_percent,
      primary_reset_at: primary === null ? null : primary.reset_at,
      secondary_window: body.rateLimit.secondary_window === null || body.rateLimit.secondary_window === undefined ? null : 'present',
    },
  };
}

// ------------------------------------------------------------------
// Native Claude (claude.ai Pro OAuth) — /api/oauth/usage contract
// ------------------------------------------------------------------

/**
 * The two oauth/usage body shapes the claude read accepts (#610):
 *
 * - `traced-windows` (traced 2026-09-28): the windows sit under `windows`,
 *   `utilization` is a fraction (0-1), resets are `resetsAtUtc`, and an
 *   optional `scopedLimits` list carries limits with no model identity.
 * - `root-windows` (read 2026-12-10 through the sensor's own read path, key
 *   names only): the windows sit at the root, `utilization` is a percentage
 *   (0-100, past 100 when usage runs over a cap), resets are snake_case
 *   `resets_at`, `five_hour` is null while no session window applies, a
 *   window may carry a `locked_reason`, and a `limits` list names each
 *   limit's scope (`scope.model`, `scope.surface`).
 *
 * Every part the sensor reads is checked field by field, and a body of
 * neither shape fails the read closed as `unsupported-contract`, which
 * records the body's key names (never values) so the mismatch can be
 * diagnosed.
 */
export type ClaudeUsageContract = 'traced-windows' | 'root-windows';

/** Which route models one limit may cover. */
export type ClaudeLimitCoverage =
  | { readonly kind: 'all' }
  /** A per-model usage bucket (`seven_day_opus`, ...): its traced family. */
  | { readonly kind: 'bucket'; readonly bucket: string }
  /** A limit scoped to a named model (`limits[].scope.model`). */
  | { readonly kind: 'model'; readonly name: string }
  /** Coverage the body does not establish: it may cover any route. */
  | { readonly kind: 'unknown' };

/** One limit of a validated body, normalized across both contracts. */
export interface ClaudeUsageLimit {
  /** Where the body carries it: a schema key path, never a value. */
  readonly source: string;
  /** Share of the cap used: 1 is at the cap. */
  readonly usedFraction: number;
  /** The body says the limit is locked (`locked_reason` set): held as at its cap. */
  readonly locked: boolean;
  /** ISO reset time — a scheduling hint, never recovery proof; null when the body gives none. */
  readonly resetsAt: string | null;
  readonly coverage: ClaudeLimitCoverage;
}

export interface ClaudeUsageBody {
  readonly contract: ClaudeUsageContract;
  /** The five-hour session window; null when the body says none applies. */
  readonly fiveHour: ClaudeUsageLimit | null;
  /** The weekly window, required by both contracts. */
  readonly sevenDay: ClaudeUsageLimit;
  /** Every limit the body carries, both windows included. */
  readonly limits: readonly ClaudeUsageLimit[];
}

/** A strict body check: the body, or the first mismatch — a key path and
 * what was expected there, never a value. */
export type UsageBodyCheck<T> =
  | { readonly ok: true; readonly body: T }
  | { readonly ok: false; readonly mismatch: string };

const ALL_MODELS: ClaudeLimitCoverage = { kind: 'all' };
const UNKNOWN_COVERAGE: ClaudeLimitCoverage = { kind: 'unknown' };

/** The model buckets the traced contract carries under `windows`. */
const CLAUDE_TRACED_BUCKETS = [
  'seven_day_oauth_apps',
  'seven_day_opus',
  'seven_day_sonnet',
  'seven_day_cowork',
  'iguana_necktie',
] as const;

/** Root keys of the root-windows shape that are never read as a model
 * bucket: the two windows and `limits` are read by name, and the rest carry
 * the paid-credit state, the display meter and spend — no limit of the
 * subscription windows. Every OTHER root key whose value is a window in use
 * (an object with a non-null `utilization`) is a model bucket: checked
 * strictly and judged by its name (an unknown name may cover any route).
 * A null bucket, or one whose `utilization` is null, is unknown like a null
 * traced bucket — never "unlimited", and it adds no exhaustion; keys whose
 * value is not a window carry no limit and are not read. */
const CLAUDE_ROOT_NOT_BUCKETS = new Set(['five_hour', 'seven_day', 'limits', 'extra_usage', 'meter', 'spend']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function nonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Strict check of the oauth/usage body: either contract, or the first
 * mismatch. A body carrying both shapes is contradictory and fails closed. */
export function checkClaudeUsageBody(raw: string): UsageBodyCheck<ClaudeUsageBody> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, mismatch: 'the body is not JSON' };
  }
  if (!isRecord(parsed)) return { ok: false, mismatch: 'the body is not a JSON object' };
  const traced = parsed['windows'] !== undefined;
  const root = parsed['seven_day'] !== undefined;
  if (traced && root) return { ok: false, mismatch: 'the body carries both `windows` and a root `seven_day` (contradictory)' };
  if (traced) return checkTracedWindows(parsed);
  if (root) return checkRootWindows(parsed);
  return { ok: false, mismatch: 'neither a `windows` object (traced shape) nor a root `seven_day` window (2026-12 shape)' };
}

/** The validated body, or null for any deviation (see checkClaudeUsageBody
 * for the reason). */
export function validateClaudeUsageBody(raw: string): ClaudeUsageBody | null {
  const check = checkClaudeUsageBody(raw);
  return check.ok ? check.body : null;
}

/** traced-windows: five_hour and seven_day REQUIRED; a model bucket and a
 * scoped limit are checked when present (r4 finding 5: a partial/invalid one
 * fails the whole read closed, never a silent drop). Null buckets stay
 * unknown, never "unlimited". */
function checkTracedWindows(root: Record<string, unknown>): UsageBodyCheck<ClaudeUsageBody> {
  const windows = root['windows'];
  if (!isRecord(windows)) return { ok: false, mismatch: 'windows: expected an object' };
  const five = tracedWindow(windows['five_hour'], 'windows.five_hour', ALL_MODELS);
  if (typeof five === 'string') return { ok: false, mismatch: five };
  const seven = tracedWindow(windows['seven_day'], 'windows.seven_day', ALL_MODELS);
  if (typeof seven === 'string') return { ok: false, mismatch: seven };
  const limits: ClaudeUsageLimit[] = [five, seven];
  for (const bucket of CLAUDE_TRACED_BUCKETS) {
    const value = windows[bucket];
    if (value === undefined || value === null) continue;
    const limit = tracedWindow(value, `windows.${bucket}`, { kind: 'bucket', bucket });
    if (typeof limit === 'string') return { ok: false, mismatch: limit };
    limits.push(limit);
  }
  const scoped = root['scopedLimits'];
  if (scoped !== undefined && scoped !== null) {
    if (!Array.isArray(scoped)) return { ok: false, mismatch: 'scopedLimits: expected a list' };
    for (const [index, entry] of scoped.entries()) {
      const path = `scopedLimits[${index}]`;
      if (!isRecord(entry)) return { ok: false, mismatch: `${path}: expected an object` };
      if (!nonNegativeNumber(entry['percent'])) return { ok: false, mismatch: `${path}.percent: expected a fraction from 0` };
      if (!isIsoTime(entry['resetsAtUtc'])) return { ok: false, mismatch: `${path}.resetsAtUtc: expected an ISO time` };
      // Scoped limits carry no model identity in the traced view: an
      // exhausted one might cover the route.
      limits.push({ source: path, usedFraction: entry['percent'], locked: false, resetsAt: entry['resetsAtUtc'], coverage: UNKNOWN_COVERAGE });
    }
  }
  return { ok: true, body: { contract: 'traced-windows', fiveHour: five, sevenDay: seven, limits } };
}

function tracedWindow(value: unknown, path: string, coverage: ClaudeLimitCoverage): ClaudeUsageLimit | string {
  if (!isRecord(value)) return `${path}: expected an object`;
  const utilization = value['utilization'];
  if (!nonNegativeNumber(utilization) || utilization > 1) return `${path}.utilization: expected a fraction from 0 to 1`;
  const resetsAt = value['resetsAtUtc'];
  if (!isIsoTime(resetsAt)) return `${path}.resetsAtUtc: expected an ISO time`;
  return { source: path, usedFraction: utilization, locked: false, resetsAt, coverage };
}

/** root-windows: `seven_day` REQUIRED; `five_hour` present, a window or
 * null; every root model bucket that holds a window and every `limits`
 * entry checked strictly. */
function checkRootWindows(root: Record<string, unknown>): UsageBodyCheck<ClaudeUsageBody> {
  if (!('five_hour' in root)) return { ok: false, mismatch: 'five_hour: expected a window or null (key missing)' };
  const five = root['five_hour'] === null ? null : rootWindow(root['five_hour'], 'five_hour', ALL_MODELS);
  if (typeof five === 'string') return { ok: false, mismatch: five };
  const seven = rootWindow(root['seven_day'], 'seven_day', ALL_MODELS);
  if (typeof seven === 'string') return { ok: false, mismatch: seven };
  const limits: ClaudeUsageLimit[] = five === null ? [seven] : [five, seven];
  for (const [key, value] of Object.entries(root)) {
    if (CLAUDE_ROOT_NOT_BUCKETS.has(key) || !isRecord(value) || value['utilization'] === undefined || value['utilization'] === null) continue;
    const bucket = rootWindow(value, redactKey(key), { kind: 'bucket', bucket: key });
    if (typeof bucket === 'string') return { ok: false, mismatch: bucket };
    limits.push(bucket);
  }
  const listed = root['limits'];
  if (!Array.isArray(listed)) return { ok: false, mismatch: 'limits: expected a list' };
  for (const [index, entry] of listed.entries()) {
    const limit = rootListedLimit(entry, `limits[${index}]`);
    if (typeof limit === 'string') return { ok: false, mismatch: limit };
    limits.push(limit);
  }
  return { ok: true, body: { contract: 'root-windows', fiveHour: five, sevenDay: seven, limits } };
}

/** A root-windows window: `utilization` a percentage, `resets_at` an ISO
 * time or null, and a set `locked_reason` holds it as at its cap. */
function rootWindow(value: unknown, path: string, coverage: ClaudeLimitCoverage): ClaudeUsageLimit | string {
  if (!isRecord(value)) return `${path}: expected an object`;
  const utilization = value['utilization'];
  if (!nonNegativeNumber(utilization)) return `${path}.utilization: expected a percentage from 0`;
  const resetsAt = value['resets_at'];
  if (resetsAt !== null && !isIsoTime(resetsAt)) return `${path}.resets_at: expected an ISO time or null`;
  const locked = value['locked_reason'];
  return {
    source: path,
    usedFraction: utilization / 100,
    locked: locked !== undefined && locked !== null,
    resetsAt,
    coverage,
  };
}

/** One `limits` entry: `percent` a percentage (0-100: the live read of
 * 2026-12-11 showed the unscoped weekly entry equal to
 * `seven_day.utilization`, both 79), `resets_at` an ISO time or null, and
 * `scope` null (every model) or the models it covers. */
function rootListedLimit(value: unknown, path: string): ClaudeUsageLimit | string {
  if (!isRecord(value)) return `${path}: expected an object`;
  const percent = value['percent'];
  if (!nonNegativeNumber(percent)) return `${path}.percent: expected a percentage from 0`;
  const resetsAt = value['resets_at'];
  if (resetsAt !== null && !isIsoTime(resetsAt)) return `${path}.resets_at: expected an ISO time or null`;
  if (!('scope' in value)) return `${path}.scope: expected an object or null (key missing)`;
  const coverage = limitScopeCoverage(value['scope'], `${path}.scope`);
  if (typeof coverage === 'string') return coverage;
  return { source: path, usedFraction: percent / 100, locked: false, resetsAt, coverage };
}

/** A `limits` entry's scope: null covers every model; a named model covers
 * that model's family; a surface, or any other scope the body sets, is
 * coverage the sensor cannot establish (it may cover any route). */
function limitScopeCoverage(scope: unknown, path: string): ClaudeLimitCoverage | string {
  if (scope === null) return ALL_MODELS;
  if (!isRecord(scope)) return `${path}: expected an object or null`;
  if (Object.entries(scope).some(([key, value]) => key !== 'model' && value !== null)) return UNKNOWN_COVERAGE;
  const model = scope['model'];
  if (model === undefined || model === null) return UNKNOWN_COVERAGE;
  if (!isRecord(model)) return `${path}.model: expected an object or null`;
  const id = model['id'];
  const name = model['display_name'];
  if (id !== undefined && id !== null && typeof id !== 'string') return `${path}.model.id: expected a string or null`;
  if (name !== undefined && name !== null && typeof name !== 'string') return `${path}.model.display_name: expected a string or null`;
  if (typeof id === 'string' && id !== '') return { kind: 'model', name: id };
  if (typeof name === 'string' && name !== '') return { kind: 'model', name };
  return UNKNOWN_COVERAGE;
}

/** Map a validated claude body. A limit at its cap (or locked) holds the
 * route when it may cover the route's model: the windows always do, a model
 * bucket or a model-scoped limit unless its family clearly excludes the
 * route model, and unknown coverage always does (including when no route
 * model was supplied). Buckets and listed limits ONLY ADD exhaustion (r4
 * finding 5); they never prove availability. The retry hint is the LATEST
 * reset among the holding limits (none known: no hint). */
export function claudeUsageOutcome(
  body: ClaudeUsageBody,
  now: () => Date = () => new Date(),
  routeModel?: string,
): MetadataReadOutcome {
  const holding = body.limits.filter(
    (limit) => (limit.locked || limit.usedFraction >= 1) && limitMayCoverModel(limit.coverage, routeModel),
  );
  if (holding.length > 0) {
    return {
      kind: 'exhausted',
      retryAfterMs: latestResetMs(holding, now),
      detail: `claude usage limit reached: ${holding.map((limit) => limit.source).join(', ')}`,
    };
  }
  return {
    kind: 'available',
    retryAfterMs: null,
    evidence: {
      adapter: 'claude-oauth-usage',
      contract: body.contract,
      five_hour_used_fraction: body.fiveHour?.usedFraction ?? null,
      seven_day_used_fraction: body.sevenDay.usedFraction,
      limit_count: body.limits.length,
    },
  };
}

function latestResetMs(limits: readonly ClaudeUsageLimit[], now: () => Date): number | null {
  let latest: number | null = null;
  for (const limit of limits) {
    if (limit.resetsAt === null) return null; // one unknown reset: no hint at all
    const at = Date.parse(limit.resetsAt);
    if (latest === null || at > latest) latest = at;
  }
  return latest === null ? null : Math.max(0, latest - now().getTime());
}

function limitMayCoverModel(coverage: ClaudeLimitCoverage, model: string | undefined): boolean {
  if (model === undefined || model === '') return true;
  switch (coverage.kind) {
    case 'all':
    case 'unknown':
      return true;
    case 'bucket':
      return optionalBucketMayCoverModel(coverage.bucket, model);
    case 'model': {
      const scoped = modelFamily(coverage.name);
      const route = modelFamily(model);
      return scoped === null || route === null || scoped === route;
    }
  }
}

/** The Claude model family a model id or display name names, if any. */
function modelFamily(name: string): string | null {
  return /(?:^|[^a-z])(opus|sonnet|haiku|fable)(?=[^a-z]|$)/i.exec(name)?.[1]?.toLowerCase() ?? null;
}

/** Model-family coverage for an exhausted optional bucket. `false` only
 * when the bucket's traced family clearly excludes the route model; every
 * unknown case returns true (fail closed). */
function optionalBucketMayCoverModel(bucket: string, model: string): boolean {
  if (bucket === 'seven_day_opus') return /opus/i.test(model);
  if (bucket === 'seven_day_sonnet') return /sonnet/i.test(model);
  if (bucket === 'seven_day_cowork') return /cowork/i.test(model);
  return true;
}

// ------------------------------------------------------------------
// Fail-closed diagnostics (#610): key names only
// ------------------------------------------------------------------

/** What a body that fits no supported contract leaves behind: the check
 * that failed and the body's key paths with their JSON types — never a
 * value, a header or a credential. */
export interface UnsupportedContractDiagnostic {
  readonly mismatch: string;
  readonly bodyShape: readonly string[];
}

/** Recorded shape bounds: deep enough for limits[].scope.model.<field>. */
const SHAPE_MAX_DEPTH = 5;
const SHAPE_MAX_LINES = 160;

/** A key is recorded by name only when it reads as a schema name: letters,
 * digits and underscores, at most 64 long, no run of four digits (an id, a
 * date), and not 8 or more characters that mix letters and digits with no
 * underscore (a hex or base32 id such as `a3f9c2e1b7d4`). Anything else —
 * an id, an e-mail address, a UUID used as a key — is recorded as `<key>`. */
export function redactKey(key: string): string {
  const schemaName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) && !/[0-9]{4}/.test(key);
  const mixedId = key.length >= 8 && !key.includes('_') && /[A-Za-z]/.test(key) && /[0-9]/.test(key);
  return schemaName && !mixedId ? key : '<key>';
}

/** The body's key paths and the JSON type at each, one line per distinct
 * path (`seven_day.resets_at: string`, `limits[].scope: null`); array
 * elements merge under `[]`. Never a value: strings, numbers and booleans
 * are named by type only, and a key that does not read as a schema name is
 * redacted. Bounded in depth and lines. */
export function redactedBodyShape(raw: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ['<the body is not JSON>'];
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  let omitted = 0;
  const walk = (value: unknown, path: string, depth: number): void => {
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const line = `${path === '' ? '<root>' : path}: ${type}`;
    if (!seen.has(line)) {
      seen.add(line);
      if (lines.length < SHAPE_MAX_LINES) lines.push(line);
      else omitted += 1;
    }
    if (depth >= SHAPE_MAX_DEPTH) return;
    if (Array.isArray(value)) {
      for (const element of value) walk(element, `${path}[]`, depth + 1);
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        walk(child, path === '' ? redactKey(key) : `${path}.${redactKey(key)}`, depth + 1);
      }
    }
  };
  walk(parsed, '', 0);
  if (omitted > 0) lines.push(`… ${omitted} more paths`);
  return lines;
}

function earliestResetSeconds(windows: readonly (CodexWindow | null | undefined)[]): number | null {
  let earliest: number | null = null;
  for (const window of windows) {
    if (window === null || window === undefined) continue;
    if (earliest === null || window.reset_at < earliest) earliest = window.reset_at;
  }
  return earliest;
}

// ------------------------------------------------------------------
// The adapters
// ------------------------------------------------------------------

/** Shared HTTP-status triage: metadata read failures map to the sensor
 * vocabulary with owner statuses preserved and NEVER a generation
 * fallback. */
export function metadataStatusOutcome(status: number, detail: string): MetadataReadOutcome {
  if (status === 401) return { kind: 'owner-controlled', reason: 'authentication' };
  if (status === 403) return { kind: 'owner-controlled', reason: 'permission' };
  if (status === 402) return { kind: 'owner-controlled', reason: 'billing' };
  if (status === 429) {
    // The metadata ENDPOINT itself is rate limited — a read failure with a
    // bounded retry hint, never a quota verdict and never a fallback.
    return { kind: 'read-failed', reason: `metadata endpoint rate limited: ${detail}`, retryAfterMs: null };
  }
  return { kind: 'read-failed', reason: `metadata read failed (${status}): ${detail}`, retryAfterMs: null };
}

export interface MetadataAdapterOptions {
  readonly fetch: MetadataFetchPort;
  readonly resolveCredential: () => Promise<MetadataCredential | null>;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  /** The EXACT route model being checked — used by the claude adapter for
   * model-family coverage of its optional exhausted buckets (r4 #5). */
  readonly model?: string;
  readonly log?: Log;
}

export class CodexUsageAdapter {
  private readonly opts: MetadataAdapterOptions;
  constructor(opts: MetadataAdapterOptions) {
    this.opts = opts;
  }
  async read(): Promise<MetadataReadOutcome> {
    return readUsage({
      opts: this.opts,
      url: CODEX_METADATA_ENDPOINT,
      accept: 'application/json',
      check: (raw) => {
        const body = validateCodexUsageBody(raw);
        return body === null ? { ok: false, mismatch: 'not the traced wham/usage shape' } : { ok: true, body };
      },
      toOutcome: (body) => codexUsageOutcome(body),
      adapterName: 'codex',
      // The Codex client's request-side account binding (codex-client-source.rs):
      // ChatGPT-Account-Id = the credential's OWN JWT auth claim.
      extraHeaders: (credential) => ({ 'chatgpt-account-id': credential.accountBinding }),
    });
  }
}

export class ClaudeUsageAdapter {
  private readonly opts: MetadataAdapterOptions;
  constructor(opts: MetadataAdapterOptions) {
    this.opts = opts;
  }
  async read(): Promise<MetadataReadOutcome> {
    return readUsage({
      opts: this.opts,
      url: CLAUDE_METADATA_ENDPOINT,
      accept: 'application/json',
      check: checkClaudeUsageBody,
      toOutcome: (body) => claudeUsageOutcome(body, this.opts.now ?? (() => new Date()), this.opts.model),
      adapterName: 'claude',
    });
  }
}

/** Shared single-read driver: resolve credential → ONE bounded GET →
 * strict check → map. No retries, no redirects, no generation, no
 * credential logging (only the pre-computed fingerprint travels on). */
async function readUsage<T>(input: {
  readonly opts: MetadataAdapterOptions;
  readonly url: string;
  readonly accept: string;
  readonly check: (raw: string) => UsageBodyCheck<T>;
  readonly toOutcome: (body: T) => MetadataReadOutcome;
  readonly adapterName: string;
  readonly extraHeaders?: (credential: MetadataCredential) => Readonly<Record<string, string>>;
}): Promise<MetadataReadOutcome> {
  const credential = await input.opts.resolveCredential().catch(() => null);
  if (credential === null) {
    // Missing/stale/unavailable credentials are NOT a reason to bypass
    // owner control — a failed read, fail closed.
    return { kind: 'read-failed', reason: `${input.adapterName} credential unavailable`, retryAfterMs: null };
  }
  let response: { readonly status: number; readonly body: string };
  try {
    response = await input.opts.fetch.get({
      url: input.url,
      authorization: credential.authorization,
      accept: input.accept,
      timeoutMs: input.opts.timeoutMs ?? METADATA_READ_TIMEOUT_MS,
      ...(input.extraHeaders !== undefined ? { extraHeaders: input.extraHeaders(credential) } : {}),
    });
  } catch (error) {
    return { kind: 'read-failed', reason: `${input.adapterName} metadata transport failure: ${String(error).slice(0, 160)}`, retryAfterMs: null };
  }
  if (response.status !== 200) {
    return metadataStatusOutcome(response.status, input.adapterName);
  }
  const checked = input.check(response.body);
  if (!checked.ok) {
    // Partial/malformed/unknown schema — unsupported contract, fail closed.
    // The read leaves what it saw for diagnosis (#610): the failed check and
    // the body's key names, never a value.
    return {
      kind: 'owner-controlled',
      reason: 'unsupported-contract',
      diagnostic: { mismatch: checked.mismatch, bodyShape: redactedBodyShape(response.body) },
    };
  }
  return input.toOutcome(checked.body);
}

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
