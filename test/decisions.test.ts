import { runInNewContext } from 'node:vm';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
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
} from '../src/config.js';
import {
  deterministicFailureClass,
  filteredState,
  redactedText,
  supervisionDecisionRequest,
} from '../src/decisions/questions.js';
import { supervisionGuidance } from '../src/decisions/effects.js';
import {
  decisionRoute,
  deterministicOutcome,
  validateAnswer,
  validateThresholdConfig,
} from '../src/decisions/service.js';
import { closeJevIncidents } from '../src/decisions/status.js';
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

describe('state filtering', () => {
  it('redacts labeled, URL-userinfo, opaque-key, environment, and CLI secrets from decision state', () => {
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
    const errorState = filteredState({
      error: `const dsn = 'postgres://reviewer:${dsnPassword}@db.internal/app'; const opaque = 'sk-or-v1-abcdefghijklmnop';`,
    });
    expect(errorState).not.toContain(dsnPassword);
    expect(errorState).not.toContain('sk-or-v1-abcdefghijklmnop');
    expect(errorState).toContain('postgres://reviewer:[redacted]@db.internal/app');
  });
});

describe('decision provider profiles (issue #222)', () => {
  const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
  const TYPESAFE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';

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
});

describe('decision config review fixes', () => {
  function writeInstanceConfig(instance: string, body: string): string {
    mkdirSync(instance, { recursive: true });
    writeFileSync(join(instance, 'config.toml'), body);
    return instance;
  }

  it('binds an OpenRouter slot to its request path at config time', () => {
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
  });

  it('treats reserved object names as ordinary names: no prototype inheritance in profile maps', () => {
    const hostile = cloneConfig(true);
    const protoProfile = providerProfile({ protocol: 'systemone', endpoint: 'https://api.typesafe.ai/v1/systemone', model: 'injected', credential: 'typesafe' });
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
});

describe('Jev removed (owner ruling 2026-12-19)', () => {
  it('a start closes the provider-degraded incidents an enabled Jev left open, and says so once', () => {
    const db = new LedgerDb(temp('gru-jev-closed-'));
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const notifications = new NotificationCenter({ ledger, bus });
    try {
      const open = notifications.postIncident({
        kind: 'decisions.degraded.timeout', routing: 'needs-owner', severity: 'error', title: 'degraded', dedupe: 'active',
      });
      const disabledRows = () => ledger.listNotifications({ limit: 50 }).filter((row) => row.kind === 'decisions.disabled');
      expect(closeJevIncidents(notifications)).toBe(1);
      expect(ledger.getNotification(open.id)).toMatchObject({ resolvedBy: 'decisions-runtime', resolvedAt: expect.any(String) });
      expect(disabledRows()).toEqual([expect.objectContaining({ routing: 'fyi', severity: 'info', title: 'Jev decision routing disabled' })]);
      // Nothing is left open, so the next start posts nothing.
      expect(closeJevIncidents(notifications)).toBe(0);
      expect(disabledRows()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('the service wires no outside provider: the supervisor decides with the deterministic service', () => {
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toContain('decisions: new DeterministicDecisionService(config.decisions.thresholds)');
    expect(main).toContain('closeJevIncidents(notifications)');
    expect(main).not.toMatch(/\bDecisionRuntime\b|setDecisionService|readyForSurface|modeForSurface/u);
  });
});
