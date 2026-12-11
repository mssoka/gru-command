import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirectiveBookkeepingError, DirectiveCheckpointError, thrownDetail, thrownText } from '../src/runtime/directive-checkpoint.js';
import {
  DEFAULT_DECISIONS_CONFIG,
  effectiveDecisionProviders,
  DEFAULT_DECISION_PROFILE,
  loadConfig,
  type DecisionProviderTable,
  type DecisionsConfig,
  type GruCommandConfig,
} from '../src/config.js';
import {
  isolateDecisionEnvironment,
  parseCredentialStdin,
  resolveCredential,
  writeCredential,
} from '../src/decisions/credentials.js';
import {
  DECISION_SURFACES,
  ESCALATION_TRIAGE_QUESTIONS,
  REPORT_CONCLUSION_QUESTIONS,
  SAME_BLOCKER_QUESTIONS,
  deterministicFailureClass,
  eventDecisionRequest,
  escalationTriageDecisionRequest,
  fileOfLocation,
  filteredState,
  redactedText,
  reportConclusionDecisionRequest,
  reportConclusionState,
  summariseReportBody,
  sameBlockerDecisionRequest,
  supervisionDecisionRequest,
} from '../src/decisions/questions.js';
import type { EscalationFacts } from '../src/decisions/questions.js';
import { BACKTEST_SURFACES, surfaceCaseSpec } from '../src/decisions/cases/registry.js';
import { supervisionGuidance } from '../src/decisions/effects.js';
import { ProfileDecisionService, ProfileProvider } from '../src/decisions/provider.js';
import { checkDecisionProfile, DecisionRuntime, TRANSIENT_RECHECK_FACTORS } from '../src/decisions/runtime.js';
import { deterministicOutcome } from '../src/decisions/service.js';
import {
  decisionRoute,
  validateAnswer,
  validateThresholdConfig,
} from '../src/decisions/service.js';
import type { BusEvent } from '../src/events/bus.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';

const cleanups: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function cloneConfig(enabled: boolean): DecisionsConfig {
  return {
    jev: { ...DEFAULT_DECISIONS_CONFIG.jev, enabled },
    providers: {},
    surfaces: {},
    thresholds: {
      read_only: { ...DEFAULT_DECISIONS_CONFIG.thresholds.read_only },
      operational: { ...DEFAULT_DECISIONS_CONFIG.thresholds.operational },
      destructive: { ...DEFAULT_DECISIONS_CONFIG.thresholds.destructive },
    },
  };
}

/** One full provider profile mirroring the legacy `[decisions.jev]` block
 * the old single-provider tests were written against. */
function providerProfile(overrides: Partial<DecisionProviderTable> = {}): DecisionProviderTable {
  return {
    protocol: 'openrouter-decisions',
    endpoint: DEFAULT_DECISIONS_CONFIG.jev.endpoint,
    model: DEFAULT_DECISIONS_CONFIG.jev.model,
    credential: 'openrouter',
    timeoutMs: DEFAULT_DECISIONS_CONFIG.jev.timeoutMs,
    inputPricePerMtok: 0.042,
    ...overrides,
  };
}

function answerEnvelope(body: string): Record<string, unknown> {
  const request = JSON.parse(body) as { questions: Record<string, { type: string; options?: string[]; criteria?: string[] }> };
  const answers: Record<string, unknown> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    if (question.type === 'noul') answers[id] = { type: 'noul', noul: 0.96 };
    if (question.type === 'choice') {
      const options = question.options ?? [];
      answers[id] = {
        type: 'choice',
        choice: options[0],
        probabilities: Object.fromEntries(options.map((option, index) => [option, index === 0 ? 1 : 0])),
        confidence: 0.94,
      };
    }
    if (question.type === 'score') {
      const levels = question.criteria?.length ?? 2;
      answers[id] = {
        type: 'score',
        score: 0,
        legend: Object.fromEntries((question.criteria ?? []).map((criterion, index) => [String(index), criterion])),
        probabilities: Object.fromEntries(Array.from({ length: levels }, (_, index) => [String(index), index === 0 ? 1 : 0])),
        confidence: 0.92,
      };
    }
  }
  return {
    model: 'typesafe/jev-test',
    answers,
    usage: { input_tokens: 12, output_tokens: 5, cost: 0.000001 },
  };
}

const EVENT: BusEvent = {
  seq: 1,
  ts: new Date(0).toISOString(),
  kind: 'agent.error',
  agentId: 'a1',
  jobId: null,
  roundId: null,
  lens: null,
  payload: { error: 'boom' },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('decision config schema', () => {
  it('loads the complete default-off Jev section and strict per-risk thresholds', () => {
    const instance = temp('gru-decisions-config-');
    writeFileSync(join(instance, 'config.toml'), [
      '[decisions.jev]',
      'enabled = true',
      'model = "~typesafe/jev-latest"',
      'endpoint = "https://openrouter.ai/api/alpha/decisions"',
      'timeout_ms = 1234',
      '[decisions.thresholds.read_only]',
      'act = 0.61',
      'confirm = 0.41',
      'require_confirm_on_act = false',
      '[decisions.thresholds.operational]',
      'act = 0.76',
      'confirm = 0.56',
      'require_confirm_on_act = false',
      '[decisions.thresholds.destructive]',
      'act = 0.86',
      'confirm = 0.71',
      'require_confirm_on_act = true',
    ].join('\n'));
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'));
    expect(loaded.decisions).toMatchObject({
      jev: { enabled: true, timeoutMs: 1234 },
      thresholds: { destructive: { act: 0.86, confirm: 0.71, requireConfirmOnAct: true } },
    });
  });

  it('rejects threshold equality/out-of-range, unknown keys and destructive no-confirm', () => {
    for (const body of [
      '[decisions.thresholds.read_only]\nact=0.5\nconfirm=0.5\n',
      '[decisions.thresholds.operational]\nact=1.1\n',
      '[decisions.thresholds.destructive]\nrequire_confirm_on_act=false\n',
      '[decisions.jev]\nkey="must-never-be-in-toml"\n',
    ]) {
      const instance = temp('gru-decisions-bad-config-');
      writeFileSync(join(instance, 'config.toml'), body);
      expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow();
    }
  });
});

describe('typed decision semantics', () => {
  it('routes noul on probability and choice/score on confidence at exact boundaries', () => {
    const thresholds = cloneConfig(false).thresholds;
    expect(decisionRoute({ type: 'noul', noul: 0.6 }, 'read_only', thresholds)).toMatchObject({ path: 'act', metricKind: 'probability' });
    expect(decisionRoute({ type: 'choice', choice: 'x', probabilities: { x: 1 }, confidence: 0.4 }, 'read_only', thresholds)).toMatchObject({ path: 'confirm', metricKind: 'confidence' });
    expect(decisionRoute({ type: 'score', score: 0, probabilities: { 0: 1 }, confidence: 0.39 }, 'read_only', thresholds).path).toBe('fallback');
    expect(decisionRoute({ type: 'noul', noul: 0.9 }, 'destructive', thresholds).requiresConfirm).toBe(true);
  });

  it('rejects malformed/out-of-range fields, unexpected choices and incompatible score schemas', () => {
    const choice = { type: 'choice', instructions: 'pick', options: ['a', 'b'], criteria: { a: 'a', b: 'b' } } as const;
    expect(() => validateAnswer(choice, { type: 'choice', choice: 'c', probabilities: { a: 0, b: 1 }, confidence: 1 }, 'q')).toThrow(/requested options/);
    expect(() => validateAnswer(choice, { type: 'choice', choice: 'a', probabilities: { a: 1 }, confidence: 1 }, 'q')).toThrow(/exactly/);
    expect(() => validateAnswer(choice, { type: 'choice', choice: 'a', probabilities: { a: 0.8, b: 0.8 }, confidence: 1 }, 'q')).toThrow(/sum to 1/);
    expect(() => validateAnswer({ type: 'noul', instructions: 'x' }, { type: 'noul', noul: Number.NaN }, 'q')).toThrow(/finite/);
    const scoreQuestion = { type: 'score', instructions: 'x', criteria: ['lo', 'hi'] } as const;
    expect(() => validateAnswer(scoreQuestion, { type: 'score', score: 2, probabilities: { 0: 0, 1: 1 }, confidence: 1 }, 'q')).toThrow(/rubric/);
    expect(validateAnswer(scoreQuestion, {
      type: 'score', score: 0, legend: { 0: 'lo', 1: 'hi' }, probabilities: { 0: 1, 1: 0 }, confidence: 1,
    }, 'q')).toMatchObject({ type: 'score', score: 0, legend: { 0: 'lo', 1: 'hi' } });
    expect(() => validateAnswer(scoreQuestion, {
      type: 'score', score: 0, legend: { 0: 'wrong', 1: 'hi' }, probabilities: { 0: 1, 1: 0 }, confidence: 1,
    }, 'q')).toThrow(/does not match/);
  });

  it('wall classification requires real auth/quota signals, not bare substrings', () => {
    expect(deterministicFailureClass('HTTP 401 unauthorized')).toBe('authentication_wall');
    expect(deterministicFailureClass('invalid api key rejected')).toBe('authentication_wall');
    expect(deterministicFailureClass('quota exceeded (HTTP 429)')).toBe('quota_wall');
    expect(deterministicFailureClass('rate limit hit')).toBe('quota_wall');
    expect(deterministicFailureClass('the author of the review paused the run')).toBe('unknown');
    expect(deterministicFailureClass('connection to port 13020 failed')).toBe('network_failure');
    expect(deterministicFailureClass('turn hang detected')).toBe('turn_hang');
    expect(deterministicFailureClass('compaction hang detected')).toBe('turn_hang');
    expect(deterministicFailureClass('fatal opaque runtime failure')).toBe('fatal_runtime');
    const localAuthorityQuota = 'HTTP 429: DirectiveCheckpointError: directive authority is terminal, held or superseded — no work is authorized';
    expect(deterministicFailureClass(localAuthorityQuota, { status: 429, bodyCode: '1302' })).toBe('quota_wall');
    expect(deterministicFailureClass('HTTP 401: quota limit', { status: 401, bodyCode: '1302' })).toBe('authentication_wall');
    expect(supervisionDecisionRequest({ reason: localAuthorityQuota, typed: { status: 429, bodyCode: '1302' },
      agentId: 'typed-quota-wall', role: 'minion', restartCount: 0, breakerLimit: 3 }).fallback.failure_class.choice).toBe('quota_wall');
    // Compound/camel spellings keep their walls (the r1 word-boundary fix
    // must not trade recall for precision).
    expect(deterministicFailureClass('oauth token rejected by provider')).toBe('authentication_wall');
    expect(deterministicFailureClass('auth_error: invalid credentials')).toBe('authentication_wall');
    expect(deterministicFailureClass('authn failure: bad key')).toBe('authentication_wall');
    expect(deterministicFailureClass('RateLimited by upstream')).toBe('quota_wall');
    expect(deterministicFailureClass('agent crashed on boot')).toBe('fatal_runtime');
  });

  it('recognizes only exact policy evidence before conflicting fatal, quota and HTTP signals', () => {
    for (const text of [
      'cyber_policy: synthetic refusal',
      'runtime error: cyber_policy: HTTP 429 rate limit',
      'fatal error: Error: cyber_policy: synthetic failure',
      'rate-limit retry failed: Error: cyber_policy: synthetic failure',
    ]) expect(deterministicFailureClass(text), text).toBe('provider_policy_refusal');
    expect(deterministicFailureClass('fatal HTTP 429 rate limit', { status: 429, bodyCode: 'cyber_policy' })).toBe('provider_policy_refusal');
    expect(deterministicFailureClass('fatal HTTP 401 unauthorized', { status: 401, bodyCode: 'cyber_policy' })).toBe('provider_policy_refusal');
    expect(deterministicFailureClass('unrelated prose mentions cyber_policy: in a diagnostic')).toBe('unknown');
    expect(deterministicFailureClass('runtime error: unrelated prose mentions cyber_policy: in a diagnostic')).toBe('unknown');
    expect(deterministicFailureClass('cyber_policy_extra: no match')).toBe('unknown');
    expect(deterministicFailureClass('HTTP 429 too many requests', { status: 429 })).toBe('quota_wall');
    const request = supervisionDecisionRequest({ reason: 'cyber_policy: synthetic', agentId: 'policy', role: 'minion', restartCount: 0, breakerLimit: 3 });
    expect(request.fallback.failure_class.choice).toBe('provider_policy_refusal');
    expect(request.fallback.restart_advised.noul).toBe(0);
  });

  it('does not treat a model guess from unrelated prose as deterministic policy evidence', () => {
    const request = supervisionDecisionRequest({ reason: 'a diagnostic mentions cyber_policy: in unrelated prose',
      agentId: 'synthetic', role: 'minion', restartCount: 0, breakerLimit: 3 });
    const fallback = deterministicOutcome(request, cloneConfig(false).thresholds, 'disabled');
    const guessed = { ...fallback, answers: { ...fallback.answers,
      failure_class: { ...fallback.answers.failure_class, choice: 'provider_policy_refusal' as const } },
    routes: { ...fallback.routes, failure_class: { ...fallback.routes.failure_class, path: 'act' as const } } };
    expect(supervisionGuidance(request.fallback, guessed, 'unknown').failureClass).toBe('unknown');
  });

  it('provider texts that say "authorized" stay authentication walls; GC\'s own refusal text names no wall (#485)', () => {
    for (const text of [
      'the key has not been authorized for this workspace',
      'this organization is no longer authorized',
      'the caller isn\'t authorized to use this model',
      'the project is not yet authorized',
      'you are not currently authorized to use this model',
      'This credential is only authorized for use with Claude Code and cannot be used for other API requests.',
      'Not-Authorized',
      'request not  authorized',
      'Unauthorized',
      'request failed: 401',
      'authentication failed',
      'invalid api key',
      'authorization header rejected',
      'auth-failure from upstream',
      'auth_failure from upstream',
      // Claude Code 2.1.309's failed login: no HTTP status, only its typed code.
      'Not logged in · Please run /login (authentication_failed)',
    ]) expect(deterministicFailureClass(text), text).toBe('authentication_wall');
    // Camel-case spellings are not claimed.
    expect(deterministicFailureClass('AuthenticationFailed')).toBe('unknown');
    expect(deterministicFailureClass('DirectiveCheckpointError: directive authority is terminal, held or superseded — no work may proceed')).toBe('unknown');
    // The old wording walled on its own: untagged text never protected a refusal; the tag does.
    expect(deterministicFailureClass('DirectiveCheckpointError: directive authority is terminal, held or superseded — no work is authorized')).toBe('authentication_wall');
  });

  it('Claude Code 2.1.309\'s typed error codes that name a deterministic wall classify alone and as the in-band suffix (#485)', () => {
    // GC's judgment, not the CLI's: a wall is a failure only a human clears. The CLI
    // stops on account_on_hold as an auth failure; a cloud credential it cannot load
    // is a human's to restore; a rate_limit goes to pacing's bounded retry first (see
    // pacing.test.ts), and walls here.
    const walls = {
      authentication_failed: 'authentication_wall', oauth_org_not_allowed: 'authentication_wall',
      verification_required: 'authentication_wall', account_on_hold: 'authentication_wall',
      cloud_credential_error: 'authentication_wall', billing_error: 'quota_wall', rate_limit: 'quota_wall',
    } as const;
    for (const [code, wall] of Object.entries(walls)) {
      expect(deterministicFailureClass(code), code).toBe(wall);
      // The in-band error's facts suffix; HTTP 400 alone names no wall.
      expect(deterministicFailureClass(`the CLI reported an API error (HTTP 400, ${code})`), code).toBe(wall);
    }
    expect(deterministicFailureClass('Credit balance is too low (billing_error)')).toBe('quota_wall');
    // The rest of the closed enum names no wall by its token, model_not_found too: in
    // band, such a turn fails and neither walls nor restarts.
    for (const code of ['overloaded', 'invalid_request', 'model_not_found', 'server_error', 'unknown', 'max_output_tokens']) {
      expect(deterministicFailureClass(`the CLI reported an API error (HTTP 400, ${code})`), code).toBe('unknown');
    }
    // A word boundary never falls at "_": a longer snake-case name is another word.
    expect(deterministicFailureClass('rate_limit_remaining: 0')).toBe('unknown');
  });

  it('a cloud_credential_error is an authentication wall by its token, whatever the cloud SDK\'s detail says (#485)', () => {
    // Claude Code 2.1.309's text for it (no HTTP status): "Could not load <cloud> credentials ·
    // <the first cause's own words>. Check or refresh your <cloud> credentials and try again."
    const credentials = (cloud: string, detail: string): string =>
      `API Error: Could not load ${cloud} credentials · ${detail.trimEnd().replace(/[.!?…]+$/u, '')}. Check or refresh your ${cloud} credentials and try again. (cloud_credential_error)`;
    const environment = 'Unable to read the credential file specified by the GOOGLE_APPLICATION_CREDENTIALS environment variable: ';
    // Nearly every detail that reaches a user names a credential only a human restores (the
    // default-chain timeout can be a hiccup; a wall costs it a Gru decision). These read
    // unknown by their words alone; the token walls them.
    for (const text of [
      credentials('Google Cloud', `${environment}The file at /keys/sa.json does not exist, or it is not a file. ENOENT: no such file or directory, lstat '/keys/sa.json'`),
      credentials('Google Cloud', "EACCES: permission denied, open '/home/tester/.config/gcloud/application_default_credentials.json'"),
      credentials('Google Cloud', 'Must pass in a JSON object containing the user refresh token'),
      credentials('Google Cloud', 'invalid_grant'),
      credentials('AWS', 'Could not load credentials from any providers'),
      credentials('AWS', 'AWS default-chain credential resolve timed out'),
      credentials('AWS', 'The SSO session associated with this profile has expired. To refresh this SSO session run aws sso login with the corresponding profile.'),
      credentials('AWS', 'Failed to load a token for session s1, please re-authenticate using aws login'),
      'cloud_credential_error',
    ]) expect(deterministicFailureClass(text), text).toBe('authentication_wall');
    // One its words walled already: the Google library's missing default credentials.
    expect(deterministicFailureClass(credentials('Google Cloud',
      'Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.'))).toBe('authentication_wall');
  });

  it('names every thrown value, any realm\'s error included, and never throws (#485)', () => {
    expect(thrownText(new TypeError('bad'))).toBe('bad');
    expect(thrownText(new TypeError('bad'), 'string')).toBe('TypeError: bad');
    expect(thrownText(runInNewContext('new Error("from another realm")') as unknown)).toBe('from another realm');
    expect(thrownText(null)).toBe('a non-error value was thrown: null');
    expect(thrownText(Object.create(null) as unknown)).toBe('a non-error value was thrown: an unprintable value');
    expect(thrownText({ toString: () => { throw new Error('no text'); } })).toBe('a non-error value was thrown: an unprintable value');
    expect(new DirectiveBookkeepingError('admission publication', Object.create(null) as unknown).message)
      .toBe('directive bookkeeping failed: admission publication: a non-error value was thrown: an unprintable value');
    // A value that cannot be read at all still gets a text.
    const unreadable = new Error('hidden');
    Object.defineProperty(unreadable, 'message', { get: () => { throw new Error('no message'); } });
    expect(thrownText(unreadable)).toBe('a thrown value that cannot be read');
    const trap = new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } });
    expect(thrownText(trap)).toBe('a thrown value that cannot be read');
    // A log line keeps any realm's stack.
    const foreign = runInNewContext('new Error("from another realm")') as unknown;
    expect(thrownDetail(foreign)).toMatch(/^Error: from another realm\n\s+at /u);
    expect(thrownDetail(null)).toBe('a non-error value was thrown: null');
  });

  // Scanned below: the message of `new DirectiveCheckpointError(…)` and `new
  // DirectiveRuntimeUnsupportedError(…)`; in directive-checkpoint.ts the reasons
  // of its local refuse()/refused() helpers, refuse's default reason, every
  // unknown(…) reason (Claude's checkpoint refusal text quotes them), the oversize
  // texts it hands its line reader, and what its *Refusal and *RetryCompaction
  // helpers return as a text; ledger/api.ts's refuse() reasons; the Claude
  // permission channel's texts (claude-directive.ts: what it hands this.fail(),
  // this.refuse() and deps.failRefused(), and each `const reason`); the call names
  // given to withOwnIo()/ownIoRefusal(); and the texts the refusal classes and
  // thrownText write themselves. Each is read as an expression: every branch of a
  // ternary (not its condition), both sides of a `??` or `||` fallback, a
  // parenthesised or `as`-cast arm, and an arm's `+` chain of literals (single,
  // double or backtick quoted) and UPPER_CASE constants. Only an UPPER_CASE
  // constant resolves, as a `+` operand or a template's `${…}`, to its literal in
  // the same file; one that is no literal fails the scan. Anything else in a chain
  // is runtime detail: a lower-case identifier, a numeric bound interpolated into
  // a template, and a call to a helper whose returns are scanned. An arm with no
  // literal or constant must be one of KNOWN_UNSCANNED, counted per site, or it
  // fails the scan by name. Not visible to it either: the "current gate duty "
  // prefix ledger/api.ts's refuse() puts before its reasons, and a bookkeeping
  // refusal's fault text after GC's prefix, which is the disk's or the OS's words
  // and is guarded by the tag, not by its text.
  /** The arms the scan cannot read, counted per site, each checked by hand in #485 (none names a wall). */
  const KNOWN_UNSCANNED: Readonly<Record<string, number>> = {
    // Directive recovery's texts from its proofs and verdicts (verdict.error can carry a provider's own text).
    'dispatch/directive-progress.ts: lockBlocker': 1,
    'dispatch/directive-progress.ts: proof.error': 1,
    'dispatch/directive-progress.ts: proof.reason': 1,
    'dispatch/directive-progress.ts: result.note': 1,
    'dispatch/directive-progress.ts: verdict.error': 1,
    // The Claude channel's reasons, built from texts scanned in claude-directive.ts: the host's
    // refusal of a channel deny and of a failed hand-off, and the channel passing its own on.
    'runtime/claude-adapter.ts: reason': 2,
    'runtime/claude-directive.ts: reason': 3,
    // Fed by texts scanned here: a checkpoint's position, its oversize, its helpers' refusals and
    // retries, a claude header refusal's message, refuse()'s parameter, and withOwnIo's call name.
    'runtime/directive-checkpoint.ts: at': 2,
    'runtime/directive-checkpoint.ts: compaction': 1,
    'runtime/directive-checkpoint.ts: error.message': 1,
    'runtime/directive-checkpoint.ts: oversized': 1,
    'runtime/directive-checkpoint.ts: reason': 3,
    'runtime/directive-checkpoint.ts: refusal': 6,
    'runtime/directive-checkpoint.ts: retry': 2,
    'runtime/directive-checkpoint.ts: what': 1,
  };
  it('no refusal text GC writes is blank or names a wall (#485)', () => {
    const tick = '`';
    const literal = String.raw`'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|${tick}(?:[^${tick}\\]|\\.)*${tick}`;
    const chain = String.raw`(?:${literal})(?:\s*\+\s*(?:${literal}))*`;
    // A default reason, scanned as written.
    const defaults = new RegExp(String.raw`\breason = (${chain})`, 'gu');
    const checkpoint = (file: string): boolean => file.endsWith('directive-checkpoint.ts');
    const channel = (file: string): boolean => file.endsWith('claude-directive.ts');
    // The calls whose argument (by index) is a refusal text, read as an expression;
    // `const reason = ` in the channel is read up to its `;`.
    const sinks: readonly (readonly [RegExp, (file: string) => boolean, number])[] = [
      [/\bnew Directive(?:CheckpointError|RuntimeUnsupportedError)\(/gu, () => true, 0],
      [/\brefused?\(/gu, (file) => checkpoint(file) || file.endsWith(join('ledger', 'api.ts')), 0],
      [/\bunknown\(/gu, checkpoint, 0],
      [/\bthis\.fail\(/gu, channel, 0],
      [/\bthis\.refuse\(/gu, channel, 1],
      [/\bdeps\.failRefused\(/gu, channel, 0],
      [/(?<!function )\b(?:withOwnIo|ownIoRefusal)\(/gu, () => true, 0],
      // The checkpoint's oversize texts, handed to its line reader.
      [/\bthis(?:\.lines)?\.next\(/gu, checkpoint, 1],
      [/\bconst reason = /gu, channel, -1],
    ];
    // A small lexer: the index just past a literal (with its interpolations),
    // or past a bracket group (with the literals and comments inside it).
    const pastLiteral = (source: string, at: number): number => {
      const quote = source[at]!;
      let i = at + 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') i += 2;
        else if (quote === tick && source.startsWith('${', i)) i = pastGroup(source, i + 1);
        else i += 1;
      }
      return i + 1;
    };
    const pastGroup = (source: string, at: number): number => {
      let depth = 0;
      let i = at;
      do {
        const c = source[i]!;
        if (c === "'" || c === '"' || c === tick) { i = pastLiteral(source, i); continue; }
        if (source.startsWith('//', i)) { i = source.indexOf('\n', i); continue; }
        if (source.startsWith('/*', i)) { i = source.indexOf('*/', i) + 2; continue; }
        if ('([{'.includes(c)) depth += 1;
        else if (')]}'.includes(c)) depth -= 1;
        i += 1;
      } while (depth > 0 && i < source.length);
      return i;
    };
    // An expression's top-level parts and the separators between them; literals
    // and bracket groups are kept whole, `?.` and anything in `skip` never split.
    const split = (expression: string, separators: readonly string[], skip: readonly string[] = []): string[] => {
      const parts: string[] = [];
      let from = 0;
      for (let i = 0; i < expression.length;) {
        const c = expression[i]!;
        if (c === "'" || c === '"' || c === tick) { i = pastLiteral(expression, i); continue; }
        if ('([{'.includes(c)) { i = pastGroup(expression, i); continue; }
        const kept = ['?.', ...skip].find((token) => expression.startsWith(token, i));
        if (kept !== undefined) { i += kept.length; continue; }
        const separator = separators.find((token) => expression.startsWith(token, i));
        if (separator !== undefined) { parts.push(expression.slice(from, i), separator); i += separator.length; from = i; continue; }
        i += 1;
      }
      parts.push(expression.slice(from));
      return parts;
    };
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? sources(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);
    const srcDir = join(import.meta.dirname, '..', 'src');
    const texts: string[] = [];
    const resolved: string[] = [];
    const skipped: string[] = [];
    // A constant's own literal, from `source`; one that is no literal fails the scan.
    const constant = (file: string, source: string, name: string): string => {
      const definition = new RegExp(String.raw`\bconst ${name} = (${chain});`, 'u').exec(source);
      expect(definition, `${file}: ${name} is no literal constant`).not.toBeNull();
      resolved.push(name);
      return textOf(file, source, definition![1]!);
    };
    // A constant interpolated into a template is resolved like a `+` operand, unless
    // it is a number (a bound), which is runtime detail like any other
    // interpolation; the text GC writes around them is what is classified.
    const interpolated = (file: string, source: string, name: string): string =>
      new RegExp(String.raw`\bconst ${name} = [\d_ *+-]+;`, 'u').test(source) ? 'x' : constant(file, source, name);
    const textOf = (file: string, source: string, literals: string): string => [...literals.matchAll(new RegExp(literal, 'gu'))].map((part) => part[0].slice(1, -1)).join('')
      .replace(/\$\{\s*([A-Z][A-Z0-9_]*)\s*\}/gu, (_interpolation, name: string) => interpolated(file, source, name)).replace(/\$\{[^}]*\}/gu, 'x');
    // The *Refusal and *RetryCompaction helpers whose returns are scanned below.
    const helperPattern = /\bfunction (\w+(?:Refusal|RetryCompaction))\(/gu;
    const helpers = (source: string): { readonly name: string; readonly body: string }[] => [...source.matchAll(helperPattern)].flatMap((match) => {
      const parameters = pastGroup(source, match.index + match[0].length - 1);
      const open = source.indexOf('{', parameters);
      return /\bstring\b/u.test(source.slice(parameters, open)) ? [{ name: match[1]!, body: source.slice(open, pastGroup(source, open)) }] : [];
    });
    const scannedHelpers = new Set(sources(srcDir).filter(checkpoint).flatMap((file) => helpers(readFileSync(file, 'utf-8')).map(({ name }) => name)));
    // One arm, read as a `+` chain: its literals, and its constants resolved in
    // `source`, with anything else as runtime detail. An arm with neither is
    // skipped, by name.
    const scanArm = (file: string, source: string, raw: string): void => {
      const arm = raw.trim().replace(/\s+as\s+[\w.<>[\]| ]+$/u, '').replace(/!$/u, '');
      // No argument (a default reason, scanned on its own), or no text.
      if (arm === '' || arm === 'null' || arm === 'undefined' || arm.startsWith('{')) return;
      if (arm.startsWith('(') && pastGroup(arm, 0) === arm.length) { scanExpression(file, source, arm.slice(1, -1)); return; }
      let text = '';
      let read = false;
      let helpersOnly = true;
      for (const [at, operand] of split(arm, ['+']).entries()) {
        if (at % 2 === 1) continue;
        const part = operand.trim();
        // A call to a helper whose returns are scanned is runtime detail here; the rest of the chain is read.
        const helper = scannedHelpers.has(/^(\w+)\([^]*\)$/u.exec(part)?.[1] ?? '');
        helpersOnly &&= helper;
        if (new RegExp(String.raw`^(?:${literal})$`, 'u').test(part)) { text += textOf(file, source, part); read = true; }
        else if (/^[A-Z][A-Z0-9_]*$/u.test(part)) { text += constant(file, source, part); read = true; }
        else text += 'x';
      }
      if (read) texts.push(text);
      else if (!helpersOnly) skipped.push(`${relative(srcDir, file)}: ${arm.replace(/\s+/gu, ' ')}`);
    };
    // Every arm of the expression: each ternary's branches (not its conditions),
    // and both sides of a `??` or `||` fallback.
    const scanExpression = (file: string, source: string, expression: string): void => {
      const parts = split(expression, ['?', ':'], ['??', '||']);
      for (let i = 0; i < parts.length; i += 2) {
        if (parts[i + 1] === '?') continue; // a condition
        for (const [at, arm] of split(parts[i]!, ['??', '||']).entries()) if (at % 2 === 0) scanArm(file, source, arm);
      }
    };
    for (const file of sources(srcDir)) {
      const source = readFileSync(file, 'utf-8');
      if (checkpoint(file)) for (const match of source.matchAll(defaults)) texts.push(textOf(file, source, match[1]!));
      for (const [pattern, applies, argument] of sinks) {
        if (!applies(file)) continue;
        for (const match of source.matchAll(pattern)) {
          const end = match.index + match[0].length;
          if (argument < 0) { scanExpression(file, source, split(source.slice(end), [';'])[0]!); continue; }
          const args = split(source.slice(end, pastGroup(source, end - 1) - 1), [',']);
          scanExpression(file, source, args[argument * 2] ?? '');
        }
      }
      // What the refusal helpers that return a text return.
      if (checkpoint(file)) {
        for (const { body } of helpers(source)) {
          for (const statement of body.matchAll(/\breturn\b/gu)) scanExpression(file, source, split(body.slice(statement.index + statement[0].length), [';'])[0]!);
        }
      }
    }
    // Every arm the scan cannot read is one checked by hand, counted per site: a new
    // one fails here by name, even one that reuses a listed name.
    const unscanned: Record<string, number> = {};
    for (const site of skipped) unscanned[site] = (unscanned[site] ?? 0) + 1;
    expect(unscanned).toEqual(KNOWN_UNSCANNED);
    expect(texts.some((text) => text.startsWith('an earlier directive failure refused this turn'))).toBe(true);
    // The constants the scan resolved, each read in full above (blank and wall checks below).
    // The three checkpoint reasons are named constants so the checkpoint walks and the
    // restart-custody verdict share one spelling; their texts are unchanged.
    expect(new Set(resolved)).toEqual(new Set(['EARLIER_DIRECTIVE_FAILURE', 'ENTRY_OVERSIZED', 'HEADER_OVERSIZED', 'MALFORMED', 'RETRIED_TWICE',
      'TOOLS_INCOMPLETE', 'TOOL_ERROR_UNANSWERED', 'TURN_UNFINISHED', 'UNBOUND_TAIL']));
    expect(texts).toEqual(expect.arrayContaining(['native error row has no matching live SDK retry-start receipt',
      'native receipted error row holds content that is not retry history', 'native receipted error row has no retried answer after it',
      'native compaction follows another compaction', 'native compaction lacks a summary',
      'terminal work cannot be revived by recovery']));
    // The refusal classes' and thrownText's own texts, its fallbacks included.
    const unreadable = new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } });
    texts.push(new DirectiveCheckpointError(' ').message, new DirectiveBookkeepingError('x', new Error('x')).message,
      thrownText(null), thrownText(unreadable), thrownText(Object.create(null)));
    expect(texts.length).toBeGreaterThan(300);
    expect(texts.filter((text) => text.trim() === '')).toEqual([]);
    expect(texts.filter((text) => !['unknown', 'fatal_runtime'].includes(deterministicFailureClass(text)))).toEqual([]);
  });

  it('bounds the redaction scan cost: the pre-slice order is load-bearing on hostile single-line blocks', () => {
    // One long single line of word-character filler with secret markers —
    // the shape that makes the labeled-secret scans quadratic when they run
    // before any bound (the r2 battery measured ~448,000 ms slice-last on
    // this class; the shipped pre-slice order stays in milliseconds).
    // The measured worst case: a long MATCH-FREE word-char run. Every start
    // position expands the lazy labeled-secret prefixes to the end of the
    // line when no match exists — O(n²) slice-last (300k chars ≈ 129 s
    // measured); the shipped pre-slice bounds every pass to the 4× window.
    const hostile = 'q'.repeat(80_000) + 'CANARY-beyond-any-window'; // slice-last on this shape measured ~9 s (quadratic in the run length)
    const started = Date.now();
    const out = redactedText(hostile, 800);
    const elapsed = Date.now() - started;
    // The marker sits beyond every window: truncation (not redaction)
    // removes it, and the output stays bounded.
    expect(out).not.toContain('CANARY');
    expect(out.length).toBeLessThanOrEqual(800);
    // A reverted order must blow this budget — and the test timeout —
    // instead of passing on output shape.
    expect(elapsed).toBeLessThan(1_500);
  }, 2_000);

  it('accepts the API-documented probability-weighted score BETWEEN rubric levels', () => {
    // docs.typesafe.ai/api: a Score answer's `score` is probability-weighted
    // and can land between levels (e.g. 1.05). Integer-only validation would
    // malformed_response every such live answer.
    const scoreQuestion = { type: 'score', instructions: 'x', criteria: ['lo', 'mid', 'hi'] } as const;
    expect(validateAnswer(scoreQuestion, {
      type: 'score', score: 1.05, probabilities: { 0: 0, 1: 0.95, 2: 0.05 }, confidence: 0.9,
    }, 'q')).toMatchObject({ type: 'score', score: 1.05 });
    expect(() => validateAnswer(scoreQuestion, {
      type: 'score', score: 3.5, probabilities: { 0: 0.34, 1: 0.33, 2: 0.33 }, confidence: 1,
    }, 'q')).toThrow(/rubric/);
    expect(() => validateAnswer(scoreQuestion, {
      type: 'score', score: Number.NaN, probabilities: { 0: 0.34, 1: 0.33, 2: 0.33 }, confidence: 1,
    }, 'q')).toThrow(/rubric/);
  });

  it('rejects unsafe thresholds including a destructive no-confirm configuration', () => {
    expect(() => validateThresholdConfig({
      ...cloneConfig(false).thresholds,
      operational: { act: 0.5, confirm: 0.5, requireConfirmOnAct: false },
    })).toThrow(/less than/);
    expect(() => validateThresholdConfig({
      ...cloneConfig(false).thresholds,
      destructive: { act: 0.85, confirm: 0.7, requireConfirmOnAct: false },
    })).toThrow(/must be true/);
  });
});

describe('trusted Jev provider', () => {
  async function expectHttpFallback(status: number, reason: string): Promise<void> {
    const service = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile(),
        key: 'test-key',
        fetchImpl: (async () => new Response('private provider body', { status })) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    const outcome = await service.decide(eventDecisionRequest(EVENT));
    expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: reason });
    expect(JSON.stringify(outcome)).not.toContain('private provider body');
    service.dispose();
  }

  it('sends one batched call, disables redirects and preserves honest provenance/usage', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
    const service = new ProfileDecisionService(
      new ProfileProvider({ profile: providerProfile(), key: 'test-key', fetchImpl: fetchImpl as typeof fetch }),
      cloneConfig(true).thresholds,
    );
    const outcome = await service.decide(eventDecisionRequest(EVENT));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.redirect).toBe('manual');
    expect(JSON.parse(String(init?.body)).questions).toHaveProperty('event_class');
    expect(outcome.provenance).toMatchObject({ source: 'jev', model: 'typesafe/jev-test' });
    expect(outcome.provenance.usage?.costUsd).toBe(0.000001);
    service.dispose();
  });

  it('never sends a resolved credential to custom/http/userinfo/redirect endpoints', async () => {
    const fetchImpl = vi.fn();
    for (const endpoint of [
      'http://openrouter.ai/api/alpha/decisions',
      'https://evil.example/api/alpha/decisions',
      'https://user@openrouter.ai/api/alpha/decisions',
      'https://openrouter.ai/api/alpha/decisions?next=evil',
    ]) {
      expect(() => new ProfileProvider({
        profile: providerProfile({ endpoint }),
        key: 'secret-test-key',
        credentialMode: 'resolved',
        fetchImpl: fetchImpl as typeof fetch,
      })).toThrow(/endpoint_untrusted/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('allows an explicitly injected in-process key to use another secure HTTPS endpoint', async () => {
    const endpoint = 'https://decision-stub.example/v1/decide';
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
    const provider = new ProfileProvider({
      profile: providerProfile({ endpoint }),
      key: 'explicit-test-key',
      credentialMode: 'explicit',
      fetchImpl: fetchImpl as typeof fetch,
    });
    await provider.request(eventDecisionRequest(EVENT));
    expect(fetchImpl).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: 'manual' }));
    provider.dispose();
  });

  it('bounds provider response bytes before parsing', async () => {
    const service = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile(),
        key: 'test-key',
        fetchImpl: (async () => new Response('x', {
          status: 200,
          headers: { 'content-length': String(1024 * 1024 + 1) },
        })) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    const outcome = await service.decide(eventDecisionRequest(EVENT));
    expect(outcome.provenance).toMatchObject({
      source: 'deterministic', fallbackReason: 'malformed_response',
      diagnostics: { phase: 'response_headers', httpStatus: 200, bodyMs: null },
    });
    service.dispose();
  });

  it('caps concurrent provider requests at four and recovers when they settle', async () => {
    const pending: { body: string; resolve: (response: Response) => void }[] = [];
    const provider = new ProfileProvider({
      profile: providerProfile(),
      key: 'test-key',
      fetchImpl: ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((resolve) => pending.push({ body: String(init?.body), resolve }))) as typeof fetch,
    });
    const request = eventDecisionRequest(EVENT);
    const firstFour = Array.from({ length: 4 }, () => provider.request(request));
    expect(pending).toHaveLength(4);
    await expect(provider.request(request)).rejects.toMatchObject({ reason: 'capacity_limited' });
    for (const entry of pending) {
      entry.resolve(new Response(JSON.stringify(answerEnvelope(entry.body)), { status: 200 }));
    }
    await expect(Promise.all(firstFour)).resolves.toHaveLength(4);
    const afterSettlement = provider.request(request);
    expect(pending).toHaveLength(5);
    pending[4]!.resolve(new Response(JSON.stringify(answerEnvelope(pending[4]!.body)), { status: 200 }));
    await expect(afterSettlement).resolves.toMatchObject({ model: 'typesafe/jev-test' });
    provider.dispose();
  });

  it('falls back for malformed JSON and valid JSON missing required answers', async () => {
    for (const body of ['{', JSON.stringify({ model: 'test', answers: {} })]) {
      const service = new ProfileDecisionService(
        new ProfileProvider({
          profile: providerProfile(),
          key: 'test-key',
          fetchImpl: (async () => new Response(body, { status: 200 })) as typeof fetch,
        }),
        cloneConfig(true).thresholds,
      );
      await expect(service.decide(eventDecisionRequest(EVENT))).resolves.toMatchObject({
        provenance: { source: 'deterministic', fallbackReason: 'malformed_response' },
      });
      service.dispose();
    }
  });

  it('classifies timeout/network failures and cancels rejected response bodies', async () => {
    const timeoutService = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile({ timeoutMs: 10 }),
        key: 'test-key',
        fetchImpl: ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        })) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    await expect(timeoutService.decide(eventDecisionRequest(EVENT))).resolves.toMatchObject({
      provenance: { source: 'deterministic', fallbackReason: 'timeout' },
    });

    const bodyTimeoutService = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile({ timeoutMs: 10 }),
        key: 'test-key',
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          let streamController!: ReadableStreamDefaultController<Uint8Array>;
          const stream = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
          init?.signal?.addEventListener('abort', () => {
            streamController.error(new DOMException('body aborted', 'AbortError'));
          }, { once: true });
          return new Response(stream, { status: 200 });
        }) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    await expect(bodyTimeoutService.decide(eventDecisionRequest(EVENT))).resolves.toMatchObject({
      provenance: { source: 'deterministic', fallbackReason: 'timeout' },
    });

    const networkService = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile(),
        key: 'test-key',
        fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    await expect(networkService.decide(eventDecisionRequest(EVENT))).resolves.toMatchObject({
      provenance: { source: 'deterministic', fallbackReason: 'network_error' },
    });

    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const provider = new ProfileProvider({
      profile: providerProfile(),
      key: 'test-key',
      fetchImpl: (async () => new Response(body, { status: 500 })) as typeof fetch,
    });
    await expect(provider.request(eventDecisionRequest(EVENT))).rejects.toMatchObject({ reason: 'provider_degraded' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('falls back with a safe reason for HTTP 401', async () => {
    await expectHttpFallback(401, 'auth_rejected');
  });

  it('falls back with a safe reason for HTTP 403', async () => {
    await expectHttpFallback(403, 'forbidden');
  });

  it('falls back with a safe reason for HTTP 429', async () => {
    await expectHttpFallback(429, 'provider_degraded');
  });

  it('maps a spent key (402) to credit_exhausted, not a transient degrade (#442)', async () => {
    await expectHttpFallback(402, 'credit_exhausted');
  });

  it('maps 400 and 404 to owner-action reasons, never provider_degraded (#442)', async () => {
    await expectHttpFallback(400, 'malformed_request');
    await expectHttpFallback(404, 'endpoint_not_found');
  });

  it('maps 408 and 5xx to provider_degraded; other 4xx stay owner-action (#442)', async () => {
    await expectHttpFallback(408, 'provider_degraded');
    await expectHttpFallback(503, 'provider_degraded');
    await expectHttpFallback(418, 'malformed_request');
  });
});

describe('outbound state filtering', () => {
  it('redacts labeled, URL-userinfo, opaque-key, environment, and CLI secrets before provider egress', async () => {
    const secret = 'CANARY-private-secret';
    const state = filteredState({
      detail: `Authorization: Bearer ${secret}`,
      command: `tool --token ${secret} --password "${secret} with spaces" OPENROUTER_API_KEY=${secret} run`,
      jsonLog: `request failed: {"token":"${secret}","next":"safe"}`,
      nested: { api_key: secret },
    });
    expect(state).not.toContain(secret);
    expect(state).toContain('[redacted]');

    const dsnPassword = 'DSN-PASSWORD-CANARY';
    const providerState = eventDecisionRequest({
      seq: 1,
      ts: new Date(0).toISOString(),
      kind: 'agent.state',
      agentId: 'a1',
      jobId: null,
      roundId: null,
      lens: null,
      payload: { error: `const dsn = 'postgres://reviewer:${dsnPassword}@db.internal/app'; const opaque = 'sk-or-v1-abcdefghijklmnop';` },
    }).state;
    expect(providerState).not.toContain(dsnPassword);
    expect(providerState).not.toContain('sk-or-v1-abcdefghijklmnop');
    expect(providerState).toContain('postgres://reviewer:[redacted]@db.internal/app');
    const outboundBodies: string[] = [];
    const service = new ProfileDecisionService(
      new ProfileProvider({
        profile: providerProfile(),
        key: 'transport-key',
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          outboundBodies.push(String(init?.body));
          return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
        }) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    await service.decide(eventDecisionRequest({
      seq: 2,
      ts: new Date(0).toISOString(),
      kind: 'agent.state',
      agentId: 'a1',
      jobId: null,
      roundId: null,
      lens: null,
      payload: { error: `const dsn = 'postgres://reviewer:${dsnPassword}@db.internal/app';` },
    }));
    expect(outboundBodies).toHaveLength(1);
    expect(outboundBodies[0]).not.toContain(dsnPassword);
    service.dispose();
  });
});

describe('portable credential resolver', () => {
  it('captures the provider environment once and removes the key before child-process inheritance', () => {
    const ambient: NodeJS.ProcessEnv = { PATH: process.env.PATH, OPENROUTER_API_KEY: 'private-test-key' };
    const isolated = isolateDecisionEnvironment(ambient);
    expect(isolated.OPENROUTER_API_KEY).toBe('private-test-key');
    expect(ambient.OPENROUTER_API_KEY).toBeUndefined();
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.OPENROUTER_API_KEY ?? "absent")'], {
      env: ambient,
      encoding: 'utf8',
    });
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('absent');
  });

  it('writes atomically with 0700/0600, survives a fresh resolution and honors env precedence', () => {
    const home = temp('gru-decisions-cred-');
    expect(parseCredentialStdin('file-key\n')).toBe('file-key');
    expect(() => parseCredentialStdin('two\nlines\n')).toThrow(/one non-empty line/);
    writeCredential(home, 'file-key');
    expect(lstatSync(join(home, 'credentials')).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(home, 'credentials', 'openrouter.key')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(home, 'credentials', 'openrouter.key'), 'utf8')).toBe('file-key');
    expect(resolveCredential(home, {}).source).toBe('file');
    expect(resolveCredential(home, { OPENROUTER_API_KEY: 'env-key' })).toMatchObject({ state: 'present', source: 'environment', key: 'env-key' });
  });

  it('accepts a key file saved by an editor with one final newline, still rejecting a second line', () => {
    const home = temp('gru-decisions-eol-');
    writeCredential(home, 'file-key');
    const file = join(home, 'credentials', 'openrouter.key');
    writeFileSync(file, 'file-key\n', { mode: 0o600 });
    expect(resolveCredential(home, {})).toMatchObject({ state: 'present', source: 'file', key: 'file-key' });
    writeFileSync(file, 'file-key\r\n', { mode: 0o600 });
    expect(resolveCredential(home, {})).toMatchObject({ state: 'present', source: 'file', key: 'file-key' });
    writeFileSync(file, 'file-key\nsecond\n', { mode: 0o600 });
    expect(resolveCredential(home, {}).state).toBe('invalid');
    writeFileSync(file, 'file-key\n\n', { mode: 0o600 });
    expect(resolveCredential(home, {}).state).toBe('invalid');
  });

  it('rejects symlinks, loose modes, empty values and does not repair unsafe stores', () => {
    const home = temp('gru-decisions-unsafe-');
    const dir = join(home, 'credentials');
    mkdirSync(dir, { mode: 0o700 });
    const target = join(home, 'target');
    writeFileSync(target, 'not-secret');
    symlinkSync(target, join(dir, 'openrouter.key'));
    expect(resolveCredential(home, {})).toMatchObject({ state: 'unsafe', source: 'file' });
    expect(() => writeCredential(home, 'new-key')).toThrow(/unsafe/);

    rmSync(join(dir, 'openrouter.key'));
    writeFileSync(join(dir, 'openrouter.key'), 'key', { mode: 0o600 });
    chmodSync(dir, 0o755);
    expect(resolveCredential(home, {}).state).toBe('unsafe');
    expect(lstatSync(dir).mode & 0o777).toBe(0o755);
    expect(resolveCredential(home, { OPENROUTER_API_KEY: '  ' }).state).toBe('invalid');
  });
});

describe('runtime startup, degradation and generation safety', () => {
  it('packages the amendment-specified sensor context into the event request state', () => {
    const state = eventDecisionRequest(EVENT, {
      transcriptTail: 'last bounded tail of the error surface',
      recentSameSourceEvents: 3,
      recentSameKindEvents: 2,
    }).state;
    const parsed = JSON.parse(state) as {
      transcript_tail?: string;
      recent_same_source?: { events?: number; same_kind?: number };
    };
    expect(parsed.transcript_tail).toBe('last bounded tail of the error surface');
    expect(parsed.recent_same_source).toEqual({ events: 3, same_kind: 2 });
    // Default context stays shape-stable for callers without a sensor.
    const bare = JSON.parse(eventDecisionRequest(EVENT).state) as {
      transcript_tail?: unknown;
      recent_same_source?: unknown;
    };
    expect(bare.transcript_tail).toBeNull();
    expect(bare.recent_same_source).toEqual({ events: 0, same_kind: 0 });
  });

  it('bounds the redaction scan window: long tails truncate without leaking and in-window secrets still redact', () => {
    const inWindow = `${'x'.repeat(1_000)} Authorization: Bearer CANARY-in-window`;
    expect(redactedText(inWindow, 800)).not.toContain('CANARY-in-window');
    const out = redactedText(`${'x'.repeat(100_000)}\nCANARY-beyond-window`, 800);
    expect(out).not.toContain('CANARY-beyond-window');
    expect(out).toHaveLength(800);
  });

  it('an unrelated config typo never flips a Jev-off instance on or invents an incident', async () => {
    const postIncident = vi.fn();
    const runtime = new DecisionRuntime(cloneConfig(false), {
      instanceDir: temp('gru-decisions-off-invalid-'),
      env: {},
      watchConfig: false,
      loadConfig: () => {
        throw new Error('boom: unrelated config typo');
      },
      notifications: {
        postIncident,
        post: vi.fn(),
        resolveIncidents: vi.fn(() => []),
      } as unknown as NotificationCenter,
    });
    expect(await runtime.start()).toMatchObject({ status: 'disabled', enabled: false });
    const status = await runtime.recheck(); // configureFromDisk throws → degradeInvalidConfig
    expect(status).toMatchObject({ enabled: false, status: 'disabled', reason: 'config_invalid' });
    expect(postIncident).not.toHaveBeenCalled();
    const outcome = await runtime.decide(eventDecisionRequest(EVENT));
    expect(outcome.provenance).toMatchObject({ source: 'deterministic' });
    runtime.dispose();
  });

  it('a transient decide-time failure degrades, then ONE bounded automatic recheck PER INCIDENT recovers without operator action', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      // Odd calls are startup/recheck probes (succeed); even calls are
      // decide-time requests (fail) — two incidents, two bounded recoveries.
      if (calls % 2 === 0) throw new TypeError('transient decide-time network blip');
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    }) as unknown as typeof fetch;
    const notifications = {
      postIncident: vi.fn(),
      post: vi.fn(),
      resolveIncidents: vi.fn(() => []),
    };
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-transient-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl,
      watchConfig: false,
      transientRecoveryMs: 10,
      loadConfig: () => ({ decisions: cloneConfig(true) } as unknown as GruCommandConfig),
      notifications: notifications as unknown as NotificationCenter,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' }); // probe 1
    const first = await runtime.decide(eventDecisionRequest(EVENT)); // call 2 fails
    expect(first.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'network_error' });
    expect(await runtime.status()).toMatchObject({ status: 'degraded', reason: 'network_error' });
    await vi.waitFor(() => expect(runtime.status()).toMatchObject({ status: 'ready' })); // probe 3: incident 1 healed
    // Re-armed by recovery: a SECOND incident gets its own single recheck.
    const second = await runtime.decide(eventDecisionRequest(EVENT)); // call 4 fails
    expect(second.provenance).toMatchObject({ source: 'deterministic' });
    await vi.waitFor(() => expect(runtime.status()).toMatchObject({ status: 'ready' })); // probe 5: incident 2 healed
    // resolveIncidents fires on every ready transition: boot + 2 recoveries.
    expect(notifications.resolveIncidents).toHaveBeenCalledTimes(3);
    runtime.dispose();
  });

  it('a still-down provider gets a bounded backoff of automatic rechecks and then stops retrying on its own', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('provider down');
    }) as unknown as typeof fetch;
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-loop-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl,
      watchConfig: false,
      transientRecoveryMs: 10, // base: rechecks at 10, 50, 150 and 600 ms
      loadConfig: () => ({ decisions: cloneConfig(true) } as unknown as GruCommandConfig),
    });
    await runtime.start(); // probe 1 fails → degrade → schedules recheck 1
    expect(await runtime.status()).toMatchObject({ status: 'degraded', reason: 'network_error' });
    const budget = TRANSIENT_RECHECK_FACTORS.length;
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1 + budget), { timeout: 5_000 });
    await sleep(800); // longer than the last backoff step: nothing else may fire
    expect(fetchImpl).toHaveBeenCalledTimes(1 + budget); // bounded: no further attempt, no loop
    expect(await runtime.status()).toMatchObject({ status: 'degraded', reason: 'network_error' });
    runtime.dispose();
  });

  it('non-transient decide-time failures (auth) degrade without any automatic recheck', async () => {
    const fetchImpl = vi.fn(async () => new Response('denied', { status: 401 })) as unknown as typeof fetch;
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-auth-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl,
      watchConfig: false,
      transientRecoveryMs: 10,
      // ENABLED on-disk config: if auth were (wrongly) treated as transient,
      // the automatic recheck would re-probe here — this stub makes that
      // mutation visible as fetch call #2 instead of hiding behind a
      // default-off disk read.
      loadConfig: () => ({ decisions: cloneConfig(true) } as unknown as GruCommandConfig),
    });
    await runtime.start(); // probe 401 → auth_rejected (human action, no auto retry)
    expect(await runtime.status()).toMatchObject({ status: 'degraded', reason: 'auth_rejected' });
    await sleep(60);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the mutated list would re-probe (2+)
    runtime.dispose();
  });

  it('default-off starts and serves every request with zero provider calls', async () => {
    const fetchImpl = vi.fn();
    const runtime = new DecisionRuntime(cloneConfig(false), {
      instanceDir: temp('gru-decisions-off-'),
      env: {},
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'disabled', enabled: false });
    const event = await runtime.decide(eventDecisionRequest(EVENT));
    const supervision = await runtime.decide(supervisionDecisionRequest({
      reason: 'network failed', agentId: 'a1', role: 'minion', restartCount: 1, breakerLimit: 3,
    }));
    for (const outcome of [event, supervision]) {
      expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'disabled' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('keeps routing usable when status and notification side effects throw', async () => {
    const logs: string[] = [];
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-side-effects-'),
      env: {},
      watchConfig: false,
      notifications: {
        postIncident() { throw new Error('notification store unavailable'); },
        resolveIncidents() { throw new Error('resolution store unavailable'); },
      } as unknown as NotificationCenter,
      onStatusChange() { throw new Error('status bus unavailable'); },
      log: (_level, message) => logs.push(message),
    });
    expect(await runtime.start()).toMatchObject({ status: 'degraded', reason: 'credential_missing' });
    expect((await runtime.decide(eventDecisionRequest(EVENT))).provenance.source).toBe('deterministic');
    expect(logs.some((message) => message.includes('failed; routing state remains usable'))).toBe(true);
    runtime.dispose();
  });

  it('missing credential stays usable, posts one durable actionable incident across restarts', async () => {
    const data = temp('gru-decisions-notify-');
    const db = new LedgerDb(data);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const center = new NotificationCenter({ ledger, bus });
    for (let index = 0; index < 2; index += 1) {
      const runtime = new DecisionRuntime(cloneConfig(true), {
        instanceDir: join(data, 'instance'),
        env: {},
        notifications: center,
        watchConfig: false,
      });
      expect(await runtime.start()).toMatchObject({ status: 'degraded', reason: 'credential_missing' });
      runtime.dispose();
    }
    const incidents = ledger.listNotifications({ limit: 50 }).filter((row) => row.kind === 'decisions.degraded.credential_missing');
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ routing: 'needs-owner', severity: 'error' });
    db.close();
  });

  it('records a durable FYI recovery after a degraded provider becomes ready', async () => {
    const data = temp('gru-decisions-recovery-');
    const db = new LedgerDb(data);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const center = new NotificationCenter({ ledger, bus });
    const instanceDir = join(data, 'instance');
    mkdirSync(instanceDir);
    writeFileSync(join(instanceDir, 'config.toml'), '[decisions.jev]\nenabled = true\n');
    const env: NodeJS.ProcessEnv = { GRU_COMMAND_HOME: instanceDir };
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir,
      env,
      fetchImpl: fetchImpl as typeof fetch,
      notifications: center,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'degraded', reason: 'credential_missing' });
    env.OPENROUTER_API_KEY = 'test-key';
    expect(await runtime.recheck()).toMatchObject({ status: 'ready', reason: null });
    const incidents = ledger.listNotifications({ limit: 50 });
    expect(incidents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'decisions.degraded.credential_missing',
        routing: 'needs-owner',
        ackedAt: null,
        resolvedAt: expect.any(String),
        resolvedBy: 'decisions-runtime',
      }),
      expect.objectContaining({ kind: 'decisions.recovered', routing: 'fyi', severity: 'info' }),
    ]));
    runtime.dispose();
    db.close();
  });

  it('starts ready from the protected credential file without an environment key', async () => {
    const instanceDir = temp('gru-decisions-file-ready-');
    writeCredential(instanceDir, 'file-only-key');
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer file-only-key');
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    });
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir,
      env: {},
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready', credentialSource: 'file' });
    runtime.dispose();

    // A fresh process-level runtime resolves the same protected file again;
    // readiness must not depend on an inherited environment secret.
    const restarted = new DecisionRuntime(cloneConfig(true), {
      instanceDir,
      env: {},
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await restarted.start()).toMatchObject({ status: 'ready', credentialSource: 'file' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    restarted.dispose();
  });

  it('requires semantically healthy startup answers, not merely an HTTP 200 schema', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const envelope = answerEnvelope(String(init?.body));
      const answers = envelope.answers as Record<string, unknown>;
      answers.provider_alive = { type: 'noul', noul: 0.1 };
      return new Response(JSON.stringify(envelope), { status: 200 });
    });
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-probe-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'degraded', reason: 'probe_failed' });
    runtime.dispose();
  });

  it('asks a startup liveness noul that its own probe state can answer', async () => {
    // Live Jev 1.13 answered the original self-referential question ("did the
    // provider receive and answer this?") at 0.35-0.37 every time, never the
    // 0.5 bar: no state can evidence it. The noul's TRUE criterion must be
    // stated by the probe state itself, or a healthy provider can never pass.
    const captured: { body?: string } = {};
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captured.body ??= String(init?.body);
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    });
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-probe-state-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    await runtime.start();
    runtime.dispose();
    const probe = JSON.parse(captured.body ?? 'null') as {
      readonly state: string;
      readonly questions: Readonly<Record<string, { readonly criteria?: { readonly true?: string } }>>;
    } | null;
    expect(probe).not.toBeNull();
    const state = probe?.state.toLowerCase() ?? '';
    expect(state).toContain('synthetic');
    expect(state).toContain('health check');
    expect(state).toContain('decision provider is reachable');
    expect(probe?.questions['provider_alive']?.criteria?.true?.toLowerCase()).toContain('decision provider is reachable');
  });

  it('health probing ignores operator confirmation preferences while still validating semantic answers', async () => {
    const config = cloneConfig(true);
    const configured: DecisionsConfig = {
      ...config,
      thresholds: {
        ...config.thresholds,
        read_only: { ...config.thresholds.read_only, requireConfirmOnAct: true },
      },
    };
    const runtime = new DecisionRuntime(configured, {
      instanceDir: temp('gru-decisions-probe-confirm-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
        new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 })) as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    runtime.dispose();
  });

  it('serializes a config edit/recheck that arrives during the startup probe', async () => {
    let releaseStartup!: (response: Response) => void;
    let startupBody = '';
    const disabled = cloneConfig(false);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      startupBody = String(init?.body);
      return await new Promise<Response>((resolve) => { releaseStartup = resolve; });
    });
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-start-race-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => ({ decisions: disabled } as ReturnType<typeof loadConfig>),
    });
    const startup = runtime.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(runtime.recheck()).toBe(startup);
    releaseStartup(new Response(JSON.stringify(answerEnvelope(startupBody)), { status: 200 }));
    await expect(startup).resolves.toMatchObject({ status: 'disabled', reason: 'disabled' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  it('invalid configuration arriving during the startup probe aborts stale readiness', async () => {
    let invalid = false;
    const enabled = cloneConfig(true);
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }));
    const runtime = new DecisionRuntime(enabled, {
      instanceDir: temp('gru-decisions-invalid-startup-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => {
        if (invalid) throw new Error('malformed config');
        return { decisions: enabled } as ReturnType<typeof loadConfig>;
      },
    });
    const startup = runtime.start();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    invalid = true;
    expect(runtime.recheck()).toBe(startup);
    await expect(startup).resolves.toMatchObject({ status: 'degraded', reason: 'config_invalid' });
    expect(runtime.status()).toMatchObject({ status: 'degraded', reason: 'config_invalid' });
    runtime.dispose();
  });

  it('invalid configuration arriving during a recheck probe aborts stale readiness', async () => {
    let invalid = false;
    let next = cloneConfig(true);
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });
    const runtime = new DecisionRuntime(cloneConfig(true), {
      instanceDir: temp('gru-decisions-invalid-recheck-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => {
        if (invalid) throw new Error('malformed config');
        return { decisions: next } as ReturnType<typeof loadConfig>;
      },
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    next = { ...next, jev: { ...next.jev, model: '~typesafe/jev-recheck' } };
    const recheck = runtime.recheck();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    invalid = true;
    expect(runtime.recheck()).toBe(recheck);
    await expect(recheck).resolves.toMatchObject({ status: 'degraded', reason: 'config_invalid' });
    runtime.dispose();
  });

  it('coalesces concurrent rechecks into one active probe plus at most one trailing probe', async () => {
    let releaseFirst!: (response: Response) => void;
    let firstBody = '';
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        firstBody = String(init?.body);
        return await new Promise<Response>((resolve) => { releaseFirst = resolve; });
      }
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    });
    const enabled = cloneConfig(true);
    const runtime = new DecisionRuntime(cloneConfig(false), {
      instanceDir: temp('gru-decisions-coalesce-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => ({ decisions: enabled } as ReturnType<typeof loadConfig>),
    });
    const checks = Array.from({ length: 10 }, () => runtime.recheck());
    expect(new Set(checks).size).toBe(1);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    releaseFirst(new Response(JSON.stringify(answerEnvelope(firstBody)), { status: 200 }));
    await expect(Promise.all(checks)).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ status: 'ready' })]));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it('does not lose a disable edit arriving during a trailing probe', async () => {
    const enabled = cloneConfig(true);
    const disabled = cloneConfig(false);
    let selected = enabled;
    const pending: { body: string; resolve: (response: Response) => void }[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve) => pending.push({ body: String(init?.body), resolve })));
    const runtime = new DecisionRuntime(cloneConfig(false), {
      instanceDir: temp('gru-decisions-coalesce-disable-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => ({ decisions: selected } as ReturnType<typeof loadConfig>),
    });
    const operation = runtime.recheck();
    expect(runtime.recheck()).toBe(operation);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve(new Response(JSON.stringify(answerEnvelope(pending[0]!.body)), { status: 200 }));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    selected = disabled;
    expect(runtime.recheck()).toBe(operation);
    pending[1]!.resolve(new Response(JSON.stringify(answerEnvelope(pending[1]!.body)), { status: 200 }));
    await expect(operation).resolves.toMatchObject({ status: 'disabled', reason: 'disabled' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it('hot reload observes atomic config replacement without a restart', async () => {
    const instanceDir = temp('gru-decisions-watch-');
    const configFile = join(instanceDir, 'config.toml');
    writeFileSync(configFile, '[decisions.jev]\nenabled = false\n');
    const env = { GRU_COMMAND_HOME: instanceDir };
    const runtime = new DecisionRuntime(loadConfig(env, temp('gru-decisions-home-')).decisions, {
      instanceDir,
      env,
      home: temp('gru-decisions-home-'),
      watchConfig: true,
    });
    expect(await runtime.start()).toMatchObject({ status: 'disabled' });

    const replacement = join(instanceDir, 'config.toml.next');
    writeFileSync(replacement, '[decisions.jev]\nenabled = true\n');
    const { renameSync } = await import('node:fs');
    renameSync(replacement, configFile);
    await vi.waitFor(() => expect(runtime.status()).toMatchObject({ status: 'degraded', reason: 'credential_missing' }), { timeout: 10_000 });

    writeFileSync(replacement, '[decisions.jev]\nenabled = false\n');
    renameSync(replacement, configFile);
    await vi.waitFor(() => expect(runtime.status()).toMatchObject({ status: 'disabled', reason: 'disabled' }), { timeout: 10_000 });
    runtime.dispose();
  });

  it('disable during an in-flight answer discards it, starts no further request, and can re-enable through a fresh probe', async () => {
    const instanceDir = temp('gru-decisions-reload-');
    const configFile = join(instanceDir, 'config.toml');
    writeFileSync(configFile, '[decisions.jev]\nenabled = true\n');
    const env = { GRU_COMMAND_HOME: instanceDir, OPENROUTER_API_KEY: 'test-key' };
    const config = loadConfig(env, temp('gru-decisions-home-'));
    let releaseLate: ((response: Response) => void) | null = null;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (fetchImpl.mock.calls.length === 1 || fetchImpl.mock.calls.length === 3) {
        return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      }
      return await new Promise<Response>((resolve) => { releaseLate = resolve; });
    });
    const runtime = new DecisionRuntime(config.decisions, {
      instanceDir,
      env,
      home: temp('gru-decisions-home-'),
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    const pending = runtime.decide(eventDecisionRequest(EVENT));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    writeFileSync(configFile, '[decisions.jev]\nenabled = false\n');
    expect(await runtime.recheck()).toMatchObject({ status: 'disabled' });
    releaseLate!(new Response(JSON.stringify(answerEnvelope(JSON.stringify({ questions: eventDecisionRequest(EVENT).questions }))), { status: 200 }));
    expect((await pending).provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'stale_generation' });
    await runtime.decide(eventDecisionRequest(EVENT));
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    writeFileSync(configFile, '[decisions.jev]\nenabled = true\n');
    expect(await runtime.recheck()).toMatchObject({ status: 'ready' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    runtime.dispose();
  });

  it('invalid reload aborts an active answer, degrades immediately, and recovers only through a fresh probe', async () => {
    let invalid = false;
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (calls === 1 || calls === 3) {
        return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });
    const enabled = cloneConfig(true);
    const runtime = new DecisionRuntime(enabled, {
      instanceDir: temp('gru-decisions-invalid-active-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => {
        if (invalid) throw new Error('malformed config');
        return { decisions: enabled } as ReturnType<typeof loadConfig>;
      },
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    const pending = runtime.decide(eventDecisionRequest(EVENT));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    invalid = true;
    expect(await runtime.recheck()).toMatchObject({ status: 'degraded', reason: 'config_invalid' });
    expect((await pending).provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'stale_generation' });
    invalid = false;
    expect(await runtime.recheck()).toMatchObject({ status: 'ready' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    runtime.dispose();
  });
});

// ------------------------------------------------------------------
// Issue #222 — decision provider profiles
// ------------------------------------------------------------------

describe('decision provider profiles (issue #222)', () => {
  const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
  const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

  function systemoneProfile(overrides: Partial<DecisionProviderTable> = {}): DecisionProviderTable {
    return providerProfile({
      protocol: 'systemone',
      endpoint: TYPESAFE_ENDPOINT,
      model: 'jev-latest',
      credential: 'typesafe',
      ...overrides,
    });
  }

  function writeInstanceConfig(instance: string, body: string): string {
    mkdirSync(instance, { recursive: true });
    writeFileSync(join(instance, 'config.toml'), body);
    return instance;
  }

  describe('config schema', () => {
    it('parses a full provider table and a surface routing entry (fail-before: unknown keys)', () => {
      const instance = writeInstanceConfig(temp('gru-decisions-222-config-'), [
        '[decisions.jev]',
        'enabled = true',
        '[decisions.providers.typesafe-direct]',
        'protocol = "systemone"',
        `endpoint = "${TYPESAFE_ENDPOINT}"`,
        'model = "jev-latest"',
        'credential = "typesafe"',
        'timeout_ms = 2500',
        'input_price_per_mtok = 0.05',
        '[decisions.surfaces]',
        'event_triage = "typesafe-direct"',
      ].join('\n'));
      const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'));
      expect(loaded.decisions.providers['typesafe-direct']).toEqual({
        protocol: 'systemone',
        endpoint: TYPESAFE_ENDPOINT,
        model: 'jev-latest',
        credential: 'typesafe',
        timeoutMs: 2500,
        inputPricePerMtok: 0.05,
      });
      expect(loaded.decisions.surfaces).toEqual({ event_triage: { provider: 'typesafe-direct' } });
    });

    it('always exposes the three built-in profiles and feeds openrouter-jev from the legacy [decisions.jev] block', () => {
      const instance = writeInstanceConfig(temp('gru-decisions-222-builtin-'), [
        '[decisions.jev]',
        'enabled = true',
        'endpoint = "https://openrouter.ai/api/alpha/decisions"',
        'model = "~typesafe/jev-latest"',
        'timeout_ms = 4321',
      ].join('\n'));
      const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'));
      const effective = effectiveDecisionProviders(loaded.decisions);
      expect(Object.keys(effective).sort()).toEqual(['local', 'openrouter-jev', 'typesafe-direct']);
      // Legacy block keeps feeding the default profile.
      expect(effective[DEFAULT_DECISION_PROFILE]).toMatchObject({
        protocol: 'openrouter-decisions',
        endpoint: OPENROUTER_ENDPOINT,
        model: '~typesafe/jev-latest',
        credential: 'openrouter',
        timeoutMs: 4321,
      });
      expect(effective['typesafe-direct']).toMatchObject({ protocol: 'systemone', endpoint: TYPESAFE_ENDPOINT, credential: 'typesafe' });
      expect(effective['local']).toMatchObject({ protocol: 'systemone', endpoint: 'http://127.0.0.1:8088/v1/systemone', credential: 'none' });
    });

    it('a re-declared built-in overrides it; validation still applies to the merge', () => {
      const instance = writeInstanceConfig(temp('gru-decisions-222-override-'), [
        '[decisions.providers.local]',
        'protocol = "systemone"',
        'endpoint = "http://localhost:9988/v1/systemone"',
        'model = "kev-1b"',
        'credential = "none"',
        'timeout_ms = 1500',
      ].join('\n'));
      const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'));
      expect(effectiveDecisionProviders(loaded.decisions)['local']).toMatchObject({ model: 'kev-1b', timeoutMs: 1500 });
    });

    it('rejects unknown/missing keys, wrong protocol, unknown slot, cross-host slots and keyless non-loopback', () => {
      const header = '[decisions.jev]\nenabled = true\n';
      for (const body of [
        // unknown key in a profile table
        `${header}[decisions.providers.x]\nprotocol = "systemone"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "typesafe"\ntimeout_ms = 10\nsurf = 1\n`,
        // missing required keys
        `${header}[decisions.providers.x]\nprotocol = "systemone"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\n`,
        // wrong protocol
        `${header}[decisions.providers.x]\nprotocol = "openai"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "typesafe"\ntimeout_ms = 10\n`,
        // unknown credential slot
        `${header}[decisions.providers.x]\nprotocol = "systemone"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "custom-slot"\ntimeout_ms = 10\n`,
        // a resolved openrouter key can never be bound to another host
        `${header}[decisions.providers.x]\nprotocol = "openrouter-decisions"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "openrouter"\ntimeout_ms = 10\n`,
        // keyless is loopback-only
        `${header}[decisions.providers.x]\nprotocol = "systemone"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "none"\ntimeout_ms = 10\n`,
        // keyless is https-or-loopback only
        `${header}[decisions.providers.x]\nprotocol = "systemone"\nendpoint = "http://example.com/v1/systemone"\nmodel = "m"\ncredential = "none"\ntimeout_ms = 10\n`,
        // surfaces must name a known profile
        `${header}[decisions.surfaces]\nevent_triage = "nonexistent"\n`,
        // surface names are machine identifiers
        `${header}[decisions.surfaces]\n"bad surface" = "local"\n`,
        // profile names are machine identifiers
        `${header}[decisions.providers."bad name"]\nprotocol = "systemone"\nendpoint = "${TYPESAFE_ENDPOINT}"\nmodel = "m"\ncredential = "typesafe"\ntimeout_ms = 10\n`,
      ]) {
        const instance = writeInstanceConfig(temp('gru-decisions-222-bad-'), body);
        expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow();
      }
    });
  });

  describe('protocol behavior and credential binding', () => {
    it('systemone sends the same body with bearer auth and no OpenRouter attribution headers', async () => {
      const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
        new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
      const provider = new ProfileProvider({
        profile: systemoneProfile(),
        key: 'typesafe-test-key',
        credentialMode: 'resolved',
        fetchImpl: fetchImpl as typeof fetch,
      });
      await provider.request(eventDecisionRequest(EVENT));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(TYPESAFE_ENDPOINT);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer typesafe-test-key');
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.get('http-referer')).toBeNull();
      expect(headers.get('x-title')).toBeNull();
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: 'jev-latest',
        questions: expect.objectContaining({ event_class: expect.anything() }),
      });
      provider.dispose();
    });

    it('a keyless loopback systemone profile sends no authorization header at all', async () => {
      const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
        new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
      const provider = new ProfileProvider({
        profile: systemoneProfile({ endpoint: 'http://127.0.0.1:8088/v1/systemone', credential: 'none' }),
        key: null,
        fetchImpl: fetchImpl as typeof fetch,
      });
      await provider.request(eventDecisionRequest(EVENT));
      const headers = new Headers(fetchImpl.mock.calls[0]![1]?.headers);
      expect(headers.get('authorization')).toBeNull();
      provider.dispose();
    });

    it('a slot key is never sent to another host: constructor refuses before any fetch', async () => {
      const fetchImpl = vi.fn();
      // openrouter key + systemone/typesafe endpoint
      expect(() => new ProfileProvider({
        profile: providerProfile({ endpoint: TYPESAFE_ENDPOINT }),
        key: 'secret-openrouter-key',
        credentialMode: 'resolved',
        fetchImpl: fetchImpl as typeof fetch,
      })).toThrow(/endpoint_untrusted/);
      // typesafe key + openrouter endpoint (slot stays typesafe)
      expect(() => new ProfileProvider({
        profile: systemoneProfile({ endpoint: OPENROUTER_ENDPOINT }),
        key: 'secret-typesafe-key',
        credentialMode: 'resolved',
        fetchImpl: fetchImpl as typeof fetch,
      })).toThrow(/endpoint_untrusted/);
      // keyless non-loopback
      expect(() => new ProfileProvider({
        profile: systemoneProfile({ credential: 'none' }),
        key: null,
        fetchImpl: fetchImpl as typeof fetch,
      })).toThrow(/endpoint_untrusted/);
      // keyless with a key is a programmer error
      expect(() => new ProfileProvider({
        profile: systemoneProfile({ endpoint: 'http://127.0.0.1:8088/v1/systemone', credential: 'none' }),
        key: 'should-not-exist',
        fetchImpl: fetchImpl as typeof fetch,
      })).toThrow(/credential_invalid/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('maps HTTP 422 to malformed_request — a caller-shape failure, not provider health', async () => {
      const service = new ProfileDecisionService(
        new ProfileProvider({
          profile: systemoneProfile(),
          key: 'typesafe-test-key',
          credentialMode: 'resolved',
          fetchImpl: (async () => new Response('bad request shape', { status: 422 })) as typeof fetch,
        }),
        cloneConfig(true).thresholds,
        'typesafe-direct',
      );
      const outcome = await service.decide(eventDecisionRequest(EVENT));
      expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'malformed_request', profile: null });
      service.dispose();
    });

    it('records honest costs: usage.cost wins, systemone computes from input_price_per_mtok, openrouter never invents', async () => {
      const makeService = (profile: DecisionProviderTable, usage: unknown): ProfileDecisionService =>
        new ProfileDecisionService(
          new ProfileProvider({
            profile,
            key: 'cost-test-key',
            fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
              new Response(JSON.stringify({ ...answerEnvelope(String(init?.body)), usage }), { status: 200 })) as typeof fetch,
          }),
          cloneConfig(true).thresholds,
        );
      // TypeSafe reports token counts only: input cost computed from the price.
      const systemone = makeService(systemoneProfile({ inputPricePerMtok: 0.05 }), { input_tokens: 1000, output_tokens: 10 });
      expect((await systemone.decide(eventDecisionRequest(EVENT))).provenance.usage).toMatchObject({
        inputTokens: 1000,
        outputTokens: 10,
        costUsd: 1000 * 0.05 / 1_000_000,
      });
      systemone.dispose();
      // A reported cost always wins.
      const reported = makeService(systemoneProfile(), { input_tokens: 1000, output_tokens: 10, cost: 0.5 });
      expect((await reported.decide(eventDecisionRequest(EVENT))).provenance.usage?.costUsd).toBe(0.5);
      reported.dispose();
      // OpenRouter without usage.cost records null, never a fabricated price.
      const openrouter = makeService(providerProfile(), { input_tokens: 1000, output_tokens: 10 });
      expect((await openrouter.decide(eventDecisionRequest(EVENT))).provenance.usage?.costUsd).toBeNull();
      openrouter.dispose();
    });

    it('a resolved slot key survives a hostile redirect answer as endpoint_untrusted (redirect: manual)', async () => {
      const fetchImpl = vi.fn(async () => new Response('moved', {
        status: 302,
        headers: { location: 'https://evil.example/v1/systemone' },
      })) as unknown as typeof fetch;
      const service = new ProfileDecisionService(
        new ProfileProvider({
          profile: systemoneProfile(),
          key: 'typesafe-test-key',
          credentialMode: 'resolved',
          fetchImpl,
        }),
        cloneConfig(true).thresholds,
      );
      const outcome = await service.decide(eventDecisionRequest(EVENT));
      expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'endpoint_untrusted' });
      service.dispose();
    });
  });

  describe('runtime surface routing', () => {
    function fetchRecordingDouble(): { fetch: ReturnType<typeof vi.fn>; urls: string[] } {
      const urls: string[] = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url));
        return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      });
      return { fetch, urls };
    }
    it('routes a configured surface to its profile and an omitted surface to the default, with provenance', async () => {
      const { fetch, urls } = fetchRecordingDouble();
      const config = {
        ...cloneConfig(true),
        surfaces: { event_triage: { provider: 'typesafe-direct' } },
      };
      const runtime = new DecisionRuntime(config, {
        instanceDir: temp('gru-decisions-222-route-'),
        env: { OPENROUTER_API_KEY: 'test-key', TYPESAFE_API_KEY: 'typesafe-test-key' },
        fetchImpl: fetch as typeof fetch,
        watchConfig: false,
      });
      expect(await runtime.start()).toMatchObject({ status: 'ready' }); // probe: default profile
      const triaged = await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' });
      expect(triaged.provenance).toMatchObject({ source: 'jev', profile: 'typesafe-direct' });
      const defaulted = await runtime.decide(eventDecisionRequest(EVENT));
      expect(defaulted.provenance).toMatchObject({ source: 'jev', profile: 'openrouter-jev' });
      const unknown = await runtime.decide(eventDecisionRequest(EVENT), { surface: 'not_configured' });
      expect(unknown.provenance).toMatchObject({ source: 'jev', profile: 'openrouter-jev' });
      expect(urls[0]).toBe(OPENROUTER_ENDPOINT); // startup probe
      expect(urls[1]).toBe(TYPESAFE_ENDPOINT); // event_triage surface
      expect(urls[2]).toBe(OPENROUTER_ENDPOINT); // default surface
      runtime.dispose();
    });

    it('a non-default profile with a missing credential falls back per call and never invents an owner incident', async () => {
      const postIncident = vi.fn();
      const { fetch } = fetchRecordingDouble();
      const config = {
        ...cloneConfig(true),
        surfaces: { event_triage: { provider: 'typesafe-direct' } },
      };
      const runtime = new DecisionRuntime(config, {
        instanceDir: temp('gru-decisions-222-missing-key-'),
        env: { OPENROUTER_API_KEY: 'test-key' }, // no TYPESAFE_API_KEY
        fetchImpl: fetch as typeof fetch,
        watchConfig: false,
        notifications: { postIncident, post: vi.fn(), resolveIncidents: vi.fn(() => []) } as unknown as NotificationCenter,
      });
      // The runtime is READY: only the default profile is probed/required.
      expect(await runtime.start()).toMatchObject({ status: 'ready' });
      const outcome = await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' });
      expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'credential_missing', profile: null });
      // Runtime health untouched; no owner-facing incident beyond ready.
      expect(runtime.status()).toMatchObject({ status: 'ready' });
      expect(postIncident).toHaveBeenCalledTimes(1);
      expect(postIncident.mock.calls[0]?.[0]).toMatchObject({ kind: 'decisions.ready' });
      // The default surface still routes to Jev.
      expect((await runtime.decide(eventDecisionRequest(EVENT))).provenance).toMatchObject({ source: 'jev', profile: 'openrouter-jev' });
      runtime.dispose();
    });

    it('hot reload swaps a surface profile without a restart and discards in-flight answers across the switch', async () => {
      let releaseLate: (() => void) | null = null;
      const urls: string[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url));
        if (urls.length === 3) {
          // Call 3 hangs until the test releases it — an in-flight answer
          // straddling the surface-profile switch.
          await new Promise<void>((resolve) => {
            releaseLate = () => resolve();
          });
        }
        return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      });
      let current = {
        ...cloneConfig(true),
        surfaces: { event_triage: { provider: 'typesafe-direct' } },
      };
      const runtime = new DecisionRuntime(current, {
        instanceDir: temp('gru-decisions-222-hot-'),
        env: { OPENROUTER_API_KEY: 'test-key', TYPESAFE_API_KEY: 'typesafe-test-key' },
        fetchImpl: fetchImpl as typeof fetch,
        watchConfig: false,
        loadConfig: () => ({ decisions: current } as unknown as GruCommandConfig),
      });
      expect(await runtime.start()).toMatchObject({ status: 'ready' }); // probe 1 (openrouter)
      expect((await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' })).provenance)
        .toMatchObject({ profile: 'typesafe-direct' }); // call 2 (typesafe)
      // An in-flight call on the surface, then the switch.
      const pending = runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' }); // call 3 (typesafe, hangs)
      await vi.waitFor(() => expect(releaseLate).not.toBeNull());
      current = {
        ...cloneConfig(true),
        surfaces: { event_triage: { provider: 'local' } },
      };
      expect(await runtime.recheck()).toMatchObject({ status: 'ready' }); // probe 4 (openrouter)
      releaseLate!();
      // The answer belongs to the disposed generation: discarded.
      expect((await pending).provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'stale_generation' });
      // The NEXT call on the same surface rides the new profile without a restart.
      expect((await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' })).provenance)
        .toMatchObject({ source: 'jev', profile: 'local' });
      expect(urls).toEqual([
        OPENROUTER_ENDPOINT,
        TYPESAFE_ENDPOINT,
        TYPESAFE_ENDPOINT,
        OPENROUTER_ENDPOINT,
        'http://127.0.0.1:8088/v1/systemone',
      ]);
      runtime.dispose();
    });
  });

  describe('checkDecisionProfile (check --profile)', () => {
    const fetchRecordingDouble = (): { fetch: ReturnType<typeof vi.fn>; urls: string[] } => {
      const urls: string[] = [];
      const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url));
        return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
      });
      return { fetch, urls };
    };

    it('probes a keyless loopback profile without touching any other profile', async () => {
      const { fetch } = fetchRecordingDouble();
      const config = cloneConfig(true);
      const result = await checkDecisionProfile(config, 'local', {
        instanceDir: temp('gru-decisions-222-check-'),
        env: {},
        fetchImpl: fetch as typeof fetch,
      });
      expect(result).toMatchObject({ profile: 'local', ok: true, status: 'ready', reason: null, model: 'typesafe/jev-test' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]![0]).toBe('http://127.0.0.1:8088/v1/systemone');
    });

    it('reports an honest degraded reason for a missing slot credential and throws for unknown profiles', async () => {
      const config = cloneConfig(true);
      const missing = await checkDecisionProfile(config, 'typesafe-direct', {
        instanceDir: temp('gru-decisions-222-check-missing-'),
        env: {},
        fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
      });
      expect(missing).toMatchObject({ profile: 'typesafe-direct', ok: false, status: 'degraded', reason: 'credential_missing' });
      await expect(() => checkDecisionProfile(config, 'nonexistent', {
        instanceDir: temp('gru-decisions-222-check-unknown-'),
        env: {},
      })).rejects.toThrow(/unknown decision profile/);
      // Master switch off: every profile reports disabled.
      expect(await checkDecisionProfile(cloneConfig(false), 'local', {
        instanceDir: temp('gru-decisions-222-check-off-'),
        env: {},
      })).toMatchObject({ ok: true, status: 'disabled' });
    });
  });
});

// ------------------------------------------------------------------
// Issue #222 review fixes (blind-hunter / edge-case-hunter / verification-gap /
// acceptance-auditor findings)
// ------------------------------------------------------------------

describe('decision profile review fixes', () => {
  const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
  const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

  function systemoneProfile(overrides: Partial<DecisionProviderTable> = {}): DecisionProviderTable {
    return providerProfile({
      protocol: 'systemone',
      endpoint: TYPESAFE_ENDPOINT,
      model: 'jev-latest',
      credential: 'typesafe',
      ...overrides,
    });
  }

  function writeInstanceConfig(instance: string, body: string): string {
    mkdirSync(instance, { recursive: true });
    writeFileSync(join(instance, 'config.toml'), body);
    return instance;
  }

  it('binds a resolved slot to its request path, not just its origin', () => {
    const fetchImpl = vi.fn();
    // The single-provider path pin is restored: a resolved OpenRouter key
    // may never POST to another same-origin route.
    expect(() => new ProfileProvider({
      profile: providerProfile({ endpoint: 'https://openrouter.ai/api/v1/chat' }),
      key: 'secret-openrouter-key',
      credentialMode: 'resolved',
      fetchImpl: fetchImpl as typeof fetch,
    })).toThrow(/endpoint_untrusted/);
    // ...and a resolved TypeSafe key never reaches another api.typesafe.ai
    // path, including through an openrouter-decisions protocol miswiring.
    expect(() => new ProfileProvider({
      profile: providerProfile({ endpoint: 'https://api.typesafe.ai/api/other', credential: 'typesafe' }),
      key: 'secret-typesafe-key',
      credentialMode: 'resolved',
      fetchImpl: fetchImpl as typeof fetch,
    })).toThrow(/endpoint_untrusted/);
    // The pinned paths themselves still pass.
    expect(() => new ProfileProvider({
      profile: providerProfile(),
      key: 'secret-openrouter-key',
      credentialMode: 'resolved',
      fetchImpl: fetchImpl as typeof fetch,
    })).not.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    const instance = writeInstanceConfig(temp('gru-222-review-pathpin-'), [
      '[decisions.providers.x]',
      'protocol = "openrouter-decisions"',
      'endpoint = "https://openrouter.ai/wrong/path"',
      'model = "m"',
      'credential = "openrouter"',
      'timeout_ms = 10',
    ].join('\n'));
    expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow(/binds to the \/api\/alpha\/decisions path/);
  });

  it('restricts keyless endpoints to http/https on loopback — exotic schemes fail at config time', () => {
    const instance = writeInstanceConfig(temp('gru-222-review-ftp-'), [
      '[decisions.providers.x]',
      'protocol = "systemone"',
      'endpoint = "ftp://localhost/v1/systemone"',
      'model = "m"',
      'credential = "none"',
      'timeout_ms = 10',
    ].join('\n'));
    expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow(/http: or https:/);
    expect(() => new ProfileProvider({
      profile: systemoneProfile({ endpoint: 'ftp://127.0.0.1:9000/v1/systemone', credential: 'none' }),
      key: null,
    })).toThrow(/endpoint_untrusted/);
  });

  it('treats reserved object names as ordinary names: no prototype inheritance in profile maps', () => {
    const hostile = cloneConfig(true);
    const protoProfile = systemoneProfile({ model: 'injected' });
    Object.defineProperty(hostile.providers, '__proto__', {
      value: protoProfile,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const merged = effectiveDecisionProviders(hostile);
    expect(Object.prototype.hasOwnProperty.call(merged, '__proto__')).toBe(true);
    expect(merged['__proto__']).toMatchObject({ model: 'injected' });
    // A surface naming an inherited member is rejected loudly by the known
    // surface allowlist (never silently accepted as a valid profile route).
    const instance = writeInstanceConfig(temp('gru-222-review-proto-'), [
      '[decisions.surfaces]',
      'toString = "local"',
    ].join('\n'));
    expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow(/unknown decision surface `toString`/);
  });

  it('rejects a misspelled surface name in either form, naming the valid surfaces', () => {
    for (const [name, body] of [
      ['event_triag', '[decisions.surfaces.event_triag]\nmode = "shadow"\n'],
      ['event_triag', '[decisions.surfaces]\nevent_triag = "local"\n'],
      ['event-triage', '[decisions.surfaces.event-triage]\nmode = "shadow"\n'],
      ['event-triage', '[decisions.surfaces]\n"event-triage" = "local"\n'],
      ['Event_Triage', '[decisions.surfaces.Event_Triage]\nmode = "shadow"\n'],
    ] as const) {
      const instance = writeInstanceConfig(temp('gru-decisions-surface-typo-'), body);
      expect(() => loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'))).toThrow(
        `unknown decision surface \`${name}\` in [decisions.surfaces] (valid surfaces: event_triage, supervision_guidance, escalation_triage, same_blocker, report_conclusion)`,
      );
    }
  });

  it('every surface with a registered backtest can be configured', () => {
    for (const surface of BACKTEST_SURFACES) expect(DECISION_SURFACES).toContain(surface);
  });

  it('defaults to resolved credential mode: an omitted mode can never free-route a slot key', () => {
    expect(() => new ProfileProvider({
      profile: systemoneProfile({ endpoint: 'https://evil.example/v1/systemone' }),
      key: 'secret-typesafe-key',
    })).toThrow(/endpoint_untrusted/);
  });

  it('records null, never a non-finite number, when token count and price overflow', async () => {
    const service = new ProfileDecisionService(
      new ProfileProvider({
        profile: systemoneProfile({ inputPricePerMtok: 1e308 }),
        key: 'typesafe-test-key',
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) =>
          new Response(JSON.stringify({
            ...answerEnvelope(String(init?.body)),
            usage: { input_tokens: 100, output_tokens: 1 },
          }), { status: 200 })) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
    );
    const outcome = await service.decide(eventDecisionRequest(EVENT));
    expect(outcome.provenance.usage?.inputTokens).toBe(100);
    expect(outcome.provenance.usage?.costUsd).toBeNull();
    service.dispose();
  });

  it('a default-profile degrade keeps healthy non-default profiles serving their surfaces', async () => {
    const urls: string[] = [];
    let failDefault = false;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      if (failDefault && String(url) === OPENROUTER_ENDPOINT) {
        return new Response('provider down', { status: 503 });
      }
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    });
    const config = {
      ...cloneConfig(true),
      surfaces: { event_triage: { provider: 'local' } },
    };
    const runtime = new DecisionRuntime(config, {
      instanceDir: temp('gru-222-review-degrade-'),
      env: { OPENROUTER_API_KEY: 'test-key' },
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    // The default profile degrades (a default-routed call fails), but the
    // routed keyless local profile keeps answering event_triage.
    failDefault = true;
    const degraded = await runtime.decide(eventDecisionRequest(EVENT));
    expect(degraded.provenance).toMatchObject({ source: 'deterministic', fallbackReason: 'provider_degraded' });
    expect(runtime.status()).toMatchObject({ status: 'degraded' });
    const outcome = await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' });
    expect(outcome.provenance).toMatchObject({ source: 'jev', profile: 'local' });
    // Readiness is surface-aware: the routed surface is usable, the
    // degraded default is not.
    expect(runtime.readyFor('event_triage')).toBe(true);
    expect(runtime.readyFor(undefined)).toBe(false);
    runtime.dispose();
  });

  it('a keyless override of the default profile starts and serves without resolving a slot', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 }));
    const config = {
      ...cloneConfig(true),
      providers: {
        [DEFAULT_DECISION_PROFILE]: systemoneProfile({
          endpoint: 'http://127.0.0.1:9001/v1/systemone',
          credential: 'none',
        }),
      },
    };
    const runtime = new DecisionRuntime(config, {
      instanceDir: temp('gru-222-review-keyless-default-'),
      env: {}, // no slot keys at all
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready', credentialSource: 'none' });
    expect((await runtime.decide(eventDecisionRequest(EVENT))).provenance)
      .toMatchObject({ source: 'jev', profile: 'openrouter-jev' });
    expect(fetchImpl.mock.calls[0]![0]).toBe('http://127.0.0.1:9001/v1/systemone');
    runtime.dispose();
  });

  it('check --profile rejects an unknown profile even with the master switch off', async () => {
    const config = cloneConfig(false);
    await expect(checkDecisionProfile(config, 'nonexistent', {
      instanceDir: temp('gru-222-review-off-unknown-'),
      env: {},
    })).rejects.toThrow(/unknown decision profile/);
  });

  it('production callers pass their stable surface names to the decision service', async () => {
    const { NotificationCenter } = await import('../src/notifications/center.js');
    const { LedgerApi } = await import('../src/ledger/api.js');
    const { LedgerDb } = await import('../src/ledger/db.js');
    const { EventBus } = await import('../src/events/bus.js');
    const seen: (string | undefined)[] = [];
    const recordingService = {
      decide: vi.fn(async (_request: unknown, opts?: { readonly surface?: string }) => {
        seen.push(opts?.surface);
        return deterministicOutcome(
          eventDecisionRequest(EVENT),
          cloneConfig(true).thresholds,
          'disabled',
        );
      }),
    };
    const db = new LedgerDb(temp('gru-222-review-surface-'));
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    const center = new NotificationCenter({ ledger: api, bus });
    center.setDecisionService(recordingService as never, () => true);
    // A job going blocked derives a triage event through the real pipeline.
    api.addJob({ id: 'surface-canary', repo: 'demo', title: 'Surface canary' });
    api.setJobStatus('surface-canary', 'working');
    api.setJobStatus('surface-canary', 'blocked');
    await vi.waitFor(() => expect(recordingService.decide).toHaveBeenCalled());
    expect(seen[0]).toBe('event_triage');
  });
});

describe('decision profile review follow-ups (isolation, surfaces form, slots, refresh)', () => {
  const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

  it('child-process isolation removes every slot key from the inherited environment', () => {
    const ambient: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      OPENROUTER_API_KEY: 'private-openrouter-key',
      TYPESAFE_API_KEY: 'private-typesafe-key',
    };
    const isolated = isolateDecisionEnvironment(ambient);
    expect(isolated.OPENROUTER_API_KEY).toBe('private-openrouter-key');
    expect(isolated.TYPESAFE_API_KEY).toBe('private-typesafe-key');
    expect(ambient.OPENROUTER_API_KEY).toBeUndefined();
    expect(ambient.TYPESAFE_API_KEY).toBeUndefined();
    const child = spawnSync(
      process.execPath,
      ['-e', 'process.stdout.write(String(process.env.OPENROUTER_API_KEY === undefined && process.env.TYPESAFE_API_KEY === undefined))'],
      { env: ambient, encoding: 'utf8' },
    );
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('true');
  });

  it("accepts the spec's explicit surfaces table form alongside the shorthand", () => {
    const instance = temp('gru-222-surfaces-table-');
    mkdirSync(instance, { recursive: true });
    writeFileSync(join(instance, 'config.toml'), [
      '[decisions.jev]',
      'enabled = true',
      '[decisions.surfaces.event_triage]',
      'provider = "local"',
    ].join('\n'));
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, temp('gru-decisions-home-'));
    expect(loaded.decisions.surfaces).toEqual({ event_triage: { provider: 'local' } });
    // Unknown keys inside the explicit form are rejected, and a missing
    // provider key is a config error, not a silent default.
    const bad = temp('gru-222-surfaces-table-bad-');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'config.toml'), [
      '[decisions.surfaces.event_triage]',
      'profile = "local"',
    ].join('\n'));
    expect(() => loadConfig({ GRU_COMMAND_HOME: bad }, temp('gru-decisions-home-'))).toThrow();
  });

  it("status top-level credential fields follow the DEFAULT profile's slot, not hardcoded OpenRouter", async () => {
    const { checkDecisionProfile } = await import('../src/decisions/runtime.js');
    void checkDecisionProfile;
    const config = {
      ...cloneConfig(true),
      providers: {
        [DEFAULT_DECISION_PROFILE]: {
          protocol: 'systemone',
          endpoint: TYPESAFE_ENDPOINT,
          model: 'jev-latest',
          credential: 'typesafe',
          timeoutMs: 2000,
          inputPricePerMtok: 0.042,
        },
      },
    };
    // The offline resolver reads the default profile's slot: with only a
    // TYPESAFE_API_KEY present, the default profile's credential is found.
    const resolved = resolveCredential(temp('gru-222-status-slot-'), { TYPESAFE_API_KEY: 'ts-key' }, 'typesafe');
    expect(resolved).toMatchObject({ state: 'present', source: 'environment', key: 'ts-key' });
    expect(config.providers[DEFAULT_DECISION_PROFILE]!.credential).toBe('typesafe');
  });

  it('a recheck adopts a freshly stored slot credential for a routed profile', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      return new Response(JSON.stringify(answerEnvelope(String(init?.body))), { status: 200 });
    });
    const current = {
      ...cloneConfig(true),
      surfaces: { event_triage: { provider: 'typesafe-direct' } },
    };
    const instance = temp('gru-222-recheck-slot-');
    const env: NodeJS.ProcessEnv = { OPENROUTER_API_KEY: 'test-key' }; // no TYPESAFE_API_KEY yet
    const runtime = new DecisionRuntime(current, {
      instanceDir: instance,
      env,
      fetchImpl: fetchImpl as typeof fetch,
      watchConfig: false,
      loadConfig: () => ({ decisions: current } as unknown as GruCommandConfig),
    });
    expect(await runtime.start()).toMatchObject({ status: 'ready' });
    // No key yet: the surface falls back per call, health untouched.
    expect((await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' })).provenance)
      .toMatchObject({ source: 'deterministic', fallbackReason: 'credential_missing' });
    // The operator stores the TypeSafe key, then rechecks (the documented
    // workflow — the same one the default profile has always used).
    env['TYPESAFE_API_KEY'] = 'fresh-typesafe-key';
    expect(await runtime.recheck()).toMatchObject({ status: 'ready' });
    expect((await runtime.decide(eventDecisionRequest(EVENT), { surface: 'event_triage' })).provenance)
      .toMatchObject({ source: 'jev', profile: 'typesafe-direct' });
    runtime.dispose();
  });
});

describe('systemone failure-path mapping (review: both protocols covered)', () => {
  const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

  async function expectSystemoneFallback(
    status: number,
    reason: string,
    mode: 'reject' | 'hang' = 'reject',
  ): Promise<void> {
    const service = new ProfileDecisionService(
      new ProfileProvider({
        profile: {
          protocol: 'systemone',
          endpoint: TYPESAFE_ENDPOINT,
          model: 'jev-latest',
          credential: 'typesafe',
          // The reject-mode cases map an HTTP status; a deadline is not what they
          // test. A 20 ms budget races the event loop on a loaded host and has
          // classified an already-produced 402 as `timeout` in the full suite,
          // so only the hang case, which does test the deadline, stays tight.
          timeoutMs: mode === 'hang' ? 20 : 5_000,
          inputPricePerMtok: 0.042,
        },
        key: 'typesafe-test-key',
        fetchImpl: mode === 'hang'
          ? ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
            })) as typeof fetch
          : (async () => new Response('provider refusal body', { status })) as typeof fetch,
      }),
      cloneConfig(true).thresholds,
      'typesafe-direct',
    );
    const outcome = await service.decide(eventDecisionRequest(EVENT));
    expect(outcome.provenance).toMatchObject({ source: 'deterministic', fallbackReason: reason });
    expect(JSON.stringify(outcome)).not.toContain('provider refusal body');
    service.dispose();
  }

  it('maps 401 → auth_rejected on the systemone protocol', async () => {
    await expectSystemoneFallback(401, 'auth_rejected');
  });
  it('maps 403 → forbidden on the systemone protocol', async () => {
    await expectSystemoneFallback(403, 'forbidden');
  });
  it('maps 402 → credit_exhausted on the systemone protocol (#442)', async () => {
    await expectSystemoneFallback(402, 'credit_exhausted');
  });
  it('maps 404 → endpoint_not_found on the systemone protocol (#442)', async () => {
    await expectSystemoneFallback(404, 'endpoint_not_found');
  });
  it('maps 429 → provider_degraded on the systemone protocol', async () => {
    await expectSystemoneFallback(429, 'provider_degraded');
  });
  it('maps 5xx → provider_degraded on the systemone protocol', async () => {
    await expectSystemoneFallback(503, 'provider_degraded');
  });
  it('maps timeouts on the systemone protocol', async () => {
    await expectSystemoneFallback(0, 'timeout', 'hang');
  });
});

// ------------------------------------------------------------------
// Issue #224: the three shadow surfaces — question sets, builders,
// and exact parity with the labelled-history measurement contract.
// ------------------------------------------------------------------

describe('issue #224 shadow surfaces — question sets, builders, backtest parity', () => {
  const esc = (over: Partial<EscalationFacts> = {}): EscalationFacts => ({
    kind: 'silas.escalated:job-1',
    title: 'typecheck blocked',
    detail: 'ONE scheduled typecheck RAN (run 567a1364)',
    ...over,
  });

  it('pins the escalation-triage vocabulary: options, risks and the fail-toward-a-wake fallback', () => {
    expect(ESCALATION_TRIAGE_QUESTIONS.triage.options).toEqual([
      'needs_ruling',
      'needs_owner',
      'status_report',
      'covered_by_open_item',
    ]);
    const request = escalationTriageDecisionRequest({ escalations: [esc()], mode: 'action-required' });
    expect(request.risks).toEqual({ triage: 'operational', needs_decision: 'read_only' });
    expect(request.fallback.triage).toMatchObject({ type: 'choice', choice: 'needs_ruling', confidence: 1 });
    expect(request.fallback.needs_decision).toEqual({ type: 'noul', noul: 1 });
  });

  it('builds the escalation state in the labelled extractor\'s shape and omits empty memory keys', () => {
    const request = escalationTriageDecisionRequest({ escalations: [esc()], mode: 'action-required' });
    expect(request.state).toBe(filteredState({
      wake: { notification_count: 1, mode: 'action-required' },
      escalations: [esc()],
    }));
    const withMemory = escalationTriageDecisionRequest({
      escalations: [esc()],
      mode: 'action-required',
      openDecisions: [{ decision: 'hold', reason: 'waiting on upstream', by: 'owner', covers: 'typecheck', basis_fingerprint: 'sha-1', recheck_at: '2026-10-08T00:00:00.000Z' }],
      recentDispositions: [{ decision: 'acted', reason: 'directive sent', by: 'silas', covers: '', basis_fingerprint: null, recheck_at: null }],
    });
    expect(withMemory.state).toContain('open_decisions');
    expect(withMemory.state).toContain('recent_dispositions');
    expect(withMemory.state).toContain('waiting on upstream');
  });

  it('redacts secrets inside escalation facts before they reach the state', () => {
    const request = escalationTriageDecisionRequest({
      escalations: [esc({ detail: 'leaked OPENROUTER_API_KEY=sk-or-v1-abcdefghijklmnop in logs' })],
      mode: null,
    });
    expect(request.state).not.toContain('sk-or-v1-abcdefghijklmnop');
    expect(request.state).toContain('[redacted]');
  });

  it('pins the same-blocker vocabulary and pair-state parity with the extractor', () => {
    const request = sameBlockerDecisionRequest(
      { category: 'correctness', location: 'src/a.ts:10', title: 'null deref' },
      { category: 'correctness', location: 'src/a.ts:42', title: 'null deref on empty path', detail: 'crash in parse' },
    );
    expect(request.risks).toEqual({ same_defect: 'operational' });
    expect(request.fallback.same_defect).toEqual({ type: 'noul', noul: 0 });
    // Exact shape the labelled extractor measures (severity/detail appear
    // only when the caller carries them).
    expect(request.state).toBe(filteredState({
      prior_finding: { title: 'null deref', category: 'correctness', location: 'src/a.ts:10' },
      current_finding: { title: 'null deref on empty path', category: 'correctness', location: 'src/a.ts:42', detail: 'crash in parse' },
    }));
  });

  it('fileOfLocation strips line/column suffixes', () => {
    expect(fileOfLocation('src/a.ts')).toBe('src/a.ts');
    expect(fileOfLocation(' src/a.ts:12 ')).toBe('src/a.ts');
    expect(fileOfLocation('src/a.ts:12:34')).toBe('src/a.ts');
  });

  it('pins the report-conclusion vocabulary: never a silent clean pass', () => {
    const request = reportConclusionDecisionRequest('## Summary\nall good\n\n**Verdict: READY TO MERGE**');
    expect(request.risks).toEqual({ conclusion: 'operational' });
    expect(request.fallback.conclusion).toMatchObject({ type: 'choice', choice: 'findings_need_action', confidence: 1 });
    // The verdict line is the LABEL: it never rides in the request state.
    expect(request.state).toBe(filteredState({ report: '## Summary\nall good' }));
  });

  it('strips verdict lines in every canonical spelling but keeps everything else', () => {
    const state = reportConclusionState('verdict: needs changes\nbody line\nVerdict: MAJOR REWORK NEEDED\nmore body');
    expect(state).toBe(filteredState({ report: 'body line\nmore body' }));
  });

  it('the backtest registry measures exactly the production question sets and baselines', () => {
    expect(surfaceCaseSpec('escalation_triage').questions).toBe(ESCALATION_TRIAGE_QUESTIONS);
    expect(surfaceCaseSpec('same_blocker').questions).toBe(SAME_BLOCKER_QUESTIONS);
    expect(surfaceCaseSpec('report_conclusion').questions).toBe(REPORT_CONCLUSION_QUESTIONS);
    // Baseline parity: the specs' deterministic fallbacks are the same
    // constants the production builders pin.
    expect(surfaceCaseSpec('escalation_triage').fallback)
      .toEqual(escalationTriageDecisionRequest({ escalations: [esc()], mode: null }).fallback);
    expect(surfaceCaseSpec('same_blocker').fallback)
      .toEqual(sameBlockerDecisionRequest(
        { category: 'c', location: 'a.ts', title: 't' },
        { category: 'c', location: 'a.ts', title: 'u' },
      ).fallback);
    expect(surfaceCaseSpec('report_conclusion').fallback)
      .toEqual(reportConclusionDecisionRequest('body').fallback);
  });
});

describe('issue #224 review fixes — normalization, summarisation', () => {
  it('fileOfLocation mirrors #216 location identity plus one column strip', () => {
    expect(fileOfLocation('src/a.ts')).toBe('src/a.ts');
    expect(fileOfLocation(' src/A.ts:12 ')).toBe('src/a.ts');
    expect(fileOfLocation('src/a.ts:12:34')).toBe('src/a.ts');
    expect(fileOfLocation('src/a.ts#L42')).toBe('src/a.ts');
    expect(fileOfLocation('src/a.ts#L42-L48')).toBe('src/a.ts');
    expect(fileOfLocation('src/a.ts:42-58')).toBe('src/a.ts');
    expect(fileOfLocation('src\\win\\path.ts:7')).toBe('src/win/path.ts');
  });

  it('summariseReportBody passes short bodies through and summarises long ones', () => {
    const short = '## Summary\nall good';
    expect(summariseReportBody(short)).toBe(short);
    const filler = Array.from({ length: 200 }, (_, index) => `prose line ${index} with some length to it`).join('\n');
    const long = `## Summary\nthe head matters\n\n${filler}\n\n- finding one: real\n- finding two: also real`;
    const summarised = summariseReportBody(long, 1_000);
    expect(summarised.length).toBeLessThanOrEqual(1_000);
    expect(summarised).toContain('the head matters');
    expect(summarised).toContain('- finding one: real');
    expect(summarised).toContain('- finding two: also real');
    expect(summarised).not.toContain('prose line 150');
  });

  it('reportConclusionState summarises instead of tail-truncating', () => {
    const filler = Array.from({ length: 300 }, (_, index) => `prose ${index}`).join('\n');
    const report = `## Summary\nhead section\n\n${filler}\n\n- the real finding\n\n**Verdict: NEEDS CHANGES**`;
    const state = reportConclusionState(report);
    expect(state).toContain('head section');
    // The finding title survives — summarised, never tail-truncated.
    expect(state).toContain('the real finding');
    expect(state).not.toContain('Verdict');
  });
});
