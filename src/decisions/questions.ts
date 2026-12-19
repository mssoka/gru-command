import type { DecisionRequest, QuestionSet, RiskClass, ScoreAnswer } from './types.js';

/**
 * The decision surface names `[decisions.surfaces]` accepted while Jev, the
 * removed outside decision provider, could route them; config.toml still
 * validates them until that section is retired. Supervision is the one
 * surface code still asks, deterministically.
 */
export const DECISION_SURFACE_EVENT_TRIAGE = 'event_triage';
export const DECISION_SURFACE_SUPERVISION = 'supervision_guidance';
export const DECISION_SURFACE_ESCALATION_TRIAGE = 'escalation_triage';
export const DECISION_SURFACE_SAME_BLOCKER = 'same_blocker';
export const DECISION_SURFACE_REPORT_CONCLUSION = 'report_conclusion';
/** Every surface `[decisions.surfaces]` may name; anything else is a typo. */
export const DECISION_SURFACES = [
  DECISION_SURFACE_EVENT_TRIAGE,
  DECISION_SURFACE_SUPERVISION,
  DECISION_SURFACE_ESCALATION_TRIAGE,
  DECISION_SURFACE_SAME_BLOCKER,
  DECISION_SURFACE_REPORT_CONCLUSION,
] as const;

const SECRET_KEY_CANONICAL = /(?:authorization|proxyauthorization|apikey|token|accesstoken|refreshtoken|idtoken|password|passwd|secret|clientsecret|credential|cookie|sessionid|sessionkey|sessiontoken|awssecretaccesskey|privatekey)/i;
const SECRET_FIELD = String.raw`(?:authorization|proxy[-_\s]?authorization|api[-_\s]?key|(?:access|refresh|id)[-_\s]?token|token|password|passwd|(?:client[-_\s]?)?secret|credential|cookie|session[-_\s]?(?:id|key|token)|aws[-_\s]?secret[-_\s]?access[-_\s]?key|private[-_\s]?key)`;
// Free-text failures often contain `Authorization: Bearer <key>`,
// `access_token=<value> remaining text`, or env-var-style
// `OPENROUTER_API_KEY=<value>` (word characters around the field name, so
// no \b boundary applies). Redact the whole line tail rather than one
// whitespace-delimited token; over-redaction is safer than sending a
// second token to the provider.
const INLINE_SECRET = new RegExp(`([A-Za-z0-9_.-]*?${SECRET_FIELD}[A-Za-z0-9_.-]*?\\s*[:=]\\s*)[^\\r\\n]*`, 'gi');
const QUOTED_SECRET = new RegExp(`((?:"|')${SECRET_FIELD}(?:"|')\\s*:\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*')`, 'gi');
const CLI_SECRET = new RegExp(`((?:--${SECRET_FIELD})\\s+)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;]+)`, 'gi');
const AUTH_SCHEME_SECRET = /\b(bearer|basic)\s+[^\s,;]+/gi;
// Findings often quote the very credential leak they report. URL userinfo
// is secret-bearing even when no field is named "password".
const URL_USERINFO_SECRET = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;
// Common opaque-key formats are redacted even when embedded in source text
// under an unhelpful variable name. Keep this intentionally conservative.
const OPAQUE_KEY_SECRET = /\b(?:sk-(?:or-v1-)?[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16}|(?:ghp|github_pat)_[A-Za-z0-9_]{12,})\b/g;
// The END marker may already have been lost to an upstream display bound.
// Treat any private-key BEGIN marker as secret-bearing through END or EOF.
const PRIVATE_KEY_BLOCK = /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_CANONICAL.test(key.replace(/[^a-z0-9]/gi, ''));
}

export function redactedText(value: string, max = 800): string {
  // Bound the scan window BEFORE any pattern pass: these regexes run on the
  // synchronous event path and untrusted single-line blocks can be
  // arbitrarily long. The 4x window leaves room for redaction markers while
  // the final slice enforces the caller's bound; every pattern pass is then
  // linear in a constant-size window, not in the raw input length.
  const bounded = value.length > max * 4 ? value.slice(0, max * 4) : value;
  return bounded
    .replace(PRIVATE_KEY_BLOCK, '[redacted private key]')
    .replace(URL_USERINFO_SECRET, '$1$2:[redacted]@')
    .replace(QUOTED_SECRET, '$1"[redacted]"')
    .replace(INLINE_SECRET, '$1[redacted]')
    .replace(CLI_SECRET, '$1[redacted]')
    .replace(AUTH_SCHEME_SECRET, '$1 [redacted]')
    .replace(OPAQUE_KEY_SECRET, '[redacted]')
    .slice(0, max);
}

function safeValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[truncated]';
  if (typeof value === 'string') return redactedText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => safeValue(item, depth + 1));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 24)) {
      out[key] = isSecretKey(key) ? '[redacted]' : safeValue(item, depth + 1);
    }
    return out;
  }
  return String(value).slice(0, 120);
}

export function filteredState(value: unknown): string {
  return JSON.stringify(safeValue(value)).slice(0, 4_000);
}

export function choiceProbabilities<Choice extends string>(
  choices: readonly Choice[],
  selected: Choice,
): Record<Choice, number> {
  return Object.fromEntries(choices.map((choice) => [choice, choice === selected ? 1 : 0])) as Record<Choice, number>;
}

function scoreFallback(score: number, levels: number): ScoreAnswer {
  return {
    type: 'score',
    score,
    probabilities: Object.fromEntries(Array.from({ length: levels }, (_, index) => [String(index), index === score ? 1 : 0])),
    confidence: 1,
  };
}

export const FAILURE_CLASSES = [
  'provider_policy_refusal',
  'transient_runtime',
  'authentication_wall',
  'quota_wall',
  'network_failure',
  'turn_hang',
  'fatal_runtime',
  'unknown',
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** A provider policy refusal: the provider's exact `cyber_policy` code, typed
 * or in the machine error's leading code form, optionally behind wrappers GC
 * itself adds. A mention elsewhere in prose is not a refusal signature. The
 * one recognizer for ordinary supervision and the isolated review workflow. */
export function isProviderPolicyRefusal(
  reason: string,
  typed?: { readonly bodyCode?: string } | null,
): boolean {
  return typed?.bodyCode === 'cyber_policy' ||
    /^(?:(?:runtime error|fatal error|rate-limit retry failed): )?(?:Error: )?cyber_policy:/u.test(reason);
}

export function deterministicFailureClass(
  reason: string,
  typed?: { readonly status?: number; readonly bodyCode?: string } | null,
): FailureClass {
  // The provider's exact policy code is terminal even when other metadata or
  // prose resembles a temporary limit.
  if (isProviderPolicyRefusal(reason, typed)) return 'provider_policy_refusal';
  // Other structured provider rejection evidence wins over conflicting prose:
  // local directive language such as "no work is authorized" must not
  // turn a typed quota response into an authentication wall.
  if (typed?.status === 401) return 'authentication_wall';
  if (typed?.status === 429) return 'quota_wall';
  if (
    typed?.status !== 402 &&
    typed?.status !== 403 &&
    (typed?.bodyCode === '1302' || typed?.bodyCode === '1308')
  ) return 'quota_wall';
  // Word-bounded signals: bare substrings wall-classified unrelated text
  // ("author" hit `auth`; "port 13020" hit `1302`). The authentication patterns:
  // the words unauthorized, oauth, auth, authn, authentication, authorization
  // and authorized; auth joined to error or failure, and authentication to
  // failed, by "_" or "-" (auth_error, auth-failure, authentication_failed);
  // "invalid api key", with or without one character between api and key; a 401
  // on its own. The quota patterns: quota; "rate limit" with or without one "-",
  // "_" or space, and an optional "ed" (rate_limit, rate-limited, ratelimit,
  // RateLimit); billing_error; insufficient balance or credit; a 402, 403, 429,
  // 1302 or 1308 on its own. A word boundary never falls at "_", so a longer
  // snake-case name is another word: authentication_error, rate_limit_error,
  // rate_limit_exceeded and insufficient_quota read unknown, as do camel-case
  // AuthenticationFailed and authError. "authorized" stays a signal: providers
  // say "no longer authorized" or "only authorized for use with Claude Code".
  //
  // Which failures wall is GC's judgment, not the CLI's: a wall is a failure
  // only a human clears. Claude Code's typed codes (its closed 2.1.309 enum)
  // that name one match: authentication_failed, oauth_org_not_allowed,
  // verification_required, account_on_hold (a refused OAuth refresh) and
  // cloud_credential_error are authentication walls; billing_error and
  // rate_limit are quota walls.
  //
  // cloud_credential_error walls by its token. 2.1.309 marks it transient
  // (apiErrorIsTransient) and its goal loop retries it, and its 60 s "AWS
  // default-chain credential resolve timed out" can be a hiccup. GC walls it
  // anyway: its detail is the first cause's text, and nearly every one that
  // reaches a user names a credential only a human restores (a refresh token, a
  // client, a key file, the default chain, SSO). A wall goes to Gru's decision
  // (an auth failure stays machine attention), so a hiccup costs a Gru decision,
  // not a lost lane.
  //
  // A rate limit is paced first: pacing's bounded retry sees one (the CLI's
  // statusless capacity off-switch, typed rate_limit, included). A quota-class
  // text (rate limit, rate_limit, 429, …) then walls here with no pacing policy,
  // or once the bounded budget is spent, and it alone walls at once when there
  // is nothing to re-deliver; pacing's other texts ("too many requests",
  // "throttled", "rate limiting") read unknown. The other codes name no wall:
  // model_not_found reads unknown. An unknown in-band error neither walls nor
  // restarts (in-band failures never restart): the turn fails, and only the
  // decision service's guidance can stop the minion. For GC's own refusals the
  // tag, not the text, is the guard (#485); GC's literal refusal texts avoid
  // wall words so an untagged one still reads `unknown`.
  if (
    /\b(?:unauthorized|oauth|oauth_org_not_allowed|verification_required|account_on_hold|cloud_credential_error|auth(?:entication[_-]failed|entication|orization|orized|n|[_-]error|[_-]failure)?)\b|invalid api.?key|\b401\b/i.test(reason)
  ) return 'authentication_wall';
  if (
    /\bquota\b|\brate[-_ ]?limit(?:ed)?\b|\bbilling_error\b|insufficient (?:balance|credit)|\b402\b|\b403\b|\b429\b|\b1302\b|\b1308\b/i.test(reason)
  ) return 'quota_wall';
  if (/network|connect|dns|socket|econn|fetch failed/i.test(reason)) return 'network_failure';
  if (/turn hang|compaction hang|silence|watchdog/i.test(reason)) return 'turn_hang';
  if (/\bfatal\b|\bpanic\b|\bcrash(?:ed|ing)?\b|disposed/i.test(reason)) return 'fatal_runtime';
  return 'unknown';
}

export const SUPERVISION_QUESTIONS = {
  failure_class: {
    type: 'choice',
    instructions: 'Classify the observed runtime failure signature into exactly one operational class.',
    options: FAILURE_CLASSES,
    criteria: {
      provider_policy_refusal: 'The provider refused this attempt on policy grounds; the refused attempt must not be replayed.',
      transient_runtime: 'A temporary runtime failure where one bounded restart is reasonable.',
      authentication_wall: 'Credentials are absent, invalid, rejected, or unauthorized; blind restart will not fix it.',
      quota_wall: 'Quota, rate, plan, balance, or provider capacity blocks requests; blind restart will not fix it.',
      network_failure: 'DNS, connection, socket, or transport failure.',
      turn_hang: 'An open turn has no events and no session-file growth past the deterministic timeout.',
      fatal_runtime: 'The runtime process/session reported an unrecoverable fatal error or crash.',
      unknown: 'The signature cannot be reliably classified.',
    },
  },
  restart_advised: {
    type: 'noul',
    instructions: 'Would one bounded runtime restart plausibly recover this exact failure?',
    criteria: {
      true: 'A restart can plausibly restore service without retrying a known authentication or quota wall.',
      false: 'A restart is futile or unsafe; operator escalation is required instead.',
    },
  },
  severity: {
    type: 'score',
    instructions: 'Rate the urgency of this runtime failure using the ordered rubric.',
    criteria: ['low: transient and recoverable', 'medium: degraded; inspect', 'high: operator intervention required'],
  },
} as const satisfies QuestionSet;
export type SupervisionQuestions = typeof SUPERVISION_QUESTIONS;
export const SUPERVISION_RISKS: Readonly<Record<keyof SupervisionQuestions, RiskClass>> = {
  failure_class: 'operational', restart_advised: 'operational', severity: 'read_only',
};

export function supervisionDecisionRequest(input: {
  readonly reason: string;
  readonly typed?: { readonly status?: number; readonly bodyCode?: string } | null;
  readonly agentId: string;
  readonly role: string;
  readonly restartCount: number;
  readonly breakerLimit: number;
}): DecisionRequest<typeof SUPERVISION_QUESTIONS> {
  const failureClass = deterministicFailureClass(input.reason, input.typed);
  const restart = failureClass !== 'provider_policy_refusal' && failureClass !== 'authentication_wall' && failureClass !== 'quota_wall';
  return {
    state: filteredState(input),
    questions: SUPERVISION_QUESTIONS,
    risks: SUPERVISION_RISKS,
    fallback: {
      failure_class: {
        type: 'choice',
        choice: failureClass,
        probabilities: choiceProbabilities(FAILURE_CLASSES, failureClass),
        confidence: 1,
      },
      restart_advised: { type: 'noul', noul: restart ? 1 : 0 },
      severity: scoreFallback(restart ? 1 : 2, 3),
    },
  };
}
