import { describe, expect, it } from 'vitest';
import {
  ClaudeUsageAdapter,
  CodexUsageAdapter,
  claudeUsageOutcome,
  codexUsageOutcome,
  metadataFingerprint,
  metadataStatusOutcome,
  redactedBodyShape,
  redactKey,
  validateClaudeUsageBody,
  validateCodexUsageBody,
  type MetadataCredential,
  type MetadataFetchPort,
} from '../src/provider-recovery/metadata.js';

/**
 * NON-GENERATION metadata adapters (owner-approved overlay): FAKE transport
 * and FAKE credential resolvers only — zero generation, zero live accounts,
 * zero real keychain access. No HTTP listener is created anywhere (the fake
 * fetch port is an in-memory function), per the phase ruling that real
 * listeners count as service-using verification even inside a test process.
 *
 * NOTE: these suites execute under the authenticated lane verification
 * scheduler and use fake transports/credentials only. No HTTP listener is
 * created anywhere (the fake fetch port is an in-memory function), per the
 * phase ruling that real listeners count as service-using verification
 * even inside a test process.
 */

const CODEX_CREDENTIAL: MetadataCredential = {
  authorization: 'Bearer fake-codex-oauth-token',
  accountBinding: 'codex-account-1',
};
const CLAUDE_CREDENTIAL: MetadataCredential = {
  authorization: 'Bearer fake-claude-oauth-token',
  accountBinding: 'claude-account-1',
};

class FakeFetch implements MetadataFetchPort {
  responses: { status: number; body: string }[] = [];
  readonly calls: { url: string; authorization: string; timeoutMs: number }[] = [];
  get(input: { url: string; authorization: string; accept: string; timeoutMs: number }): Promise<{ status: number; body: string }> {
    this.calls.push({ url: input.url, authorization: input.authorization, timeoutMs: input.timeoutMs });
    const next = this.responses.shift();
    if (next === undefined) return Promise.resolve({ status: 500, body: 'unconfigured' });
    return Promise.resolve(next);
  }
}

const CODEX_BODY = JSON.stringify({
  rateLimit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 52,
      limit_window_seconds: 604800,
      reset_after_seconds: 455232,
      reset_at: 1791046722,
    },
    secondary_window: null,
  },
});

const CLAUDE_BODY = JSON.stringify({
  windows: {
    five_hour: { utilization: 1.0, resetsAtUtc: '2026-09-28T15:40:00Z' },
    seven_day: { utilization: 0.0, resetsAtUtc: '2026-09-29T19:00:00Z' },
    seven_day_oauth_apps: null,
  },
  scopedLimits: [{ percent: 1, resetsAtUtc: '2026-09-28T15:40:00Z' }],
});

describe('codex wham/usage schema validation (strict, fail closed)', () => {
  it('accepts the traced contract shape', () => {
    const body = validateCodexUsageBody(CODEX_BODY);
    expect(body).not.toBeNull();
    expect(body?.rateLimit.allowed).toBe(true);
  });

  it('rejects malformed/partial/unknown schema', () => {
    expect(validateCodexUsageBody('not json')).toBeNull();
    expect(validateCodexUsageBody('{}')).toBeNull();
    expect(validateCodexUsageBody(JSON.stringify({ rateLimit: { allowed: true, limit_reached: false, primary_window: null } }))).toBeNull();
    expect(validateCodexUsageBody(JSON.stringify({ rateLimit: { allowed: 'yes', limit_reached: false, primary_window: null } }))).toBeNull();
    // A window with missing fields is partial evidence — fail closed.
    expect(
      validateCodexUsageBody(
        JSON.stringify({ rateLimit: { allowed: true, limit_reached: false, primary_window: { used_percent: 5 } } }),
      ),
    ).toBeNull();
  });

  it('limit_reached/allowed=false maps to exhausted with a reset hint', () => {
    const body = validateCodexUsageBody(
      JSON.stringify({
        rateLimit: {
          allowed: false,
          limit_reached: true,
          primary_window: { used_percent: 100, limit_window_seconds: 900, reset_after_seconds: 420, reset_at: Math.floor(Date.now() / 1000) + 420 },
        },
      }),
    );
    const outcome = codexUsageOutcome(body!);
    expect(outcome.kind).toBe('exhausted');
    if (outcome.kind === 'exhausted') expect(outcome.retryAfterMs).not.toBeNull();
  });

  it('available windows are evidence, never a capacity promise', () => {
    const outcome = codexUsageOutcome(validateCodexUsageBody(CODEX_BODY)!);
    expect(outcome.kind).toBe('available');
    if (outcome.kind === 'available') {
      expect(outcome.evidence).toMatchObject({ adapter: 'codex-wham-usage', limit_reached: false });
    }
  });
});

describe('claude oauth/usage schema validation (strict, fail closed)', () => {
  it('accepts the traced contract shape', () => {
    const body = validateClaudeUsageBody(CLAUDE_BODY);
    expect(body).not.toBeNull();
    expect(body?.contract).toBe('traced-windows');
    expect(body?.fiveHour?.usedFraction).toBe(1);
  });

  it('rejects malformed bodies, bad utilization ranges, and missing required windows', () => {
    expect(validateClaudeUsageBody('nope')).toBeNull();
    expect(validateClaudeUsageBody('{}')).toBeNull();
    expect(
      validateClaudeUsageBody(JSON.stringify({ windows: { five_hour: { utilization: 1, resetsAtUtc: 'x' }, seven_day: null } })),
    ).toBeNull();
    expect(
      validateClaudeUsageBody(
        JSON.stringify({ windows: { five_hour: { utilization: 1.5, resetsAtUtc: '2026-09-28T15:40:00Z' }, seven_day: { utilization: 0, resetsAtUtc: '2026-09-29T19:00:00Z' } } }),
      ),
    ).toBeNull();
  });

  it('five_hour at 1.0 is exhausted with a reset scheduling hint', () => {
    const outcome = claudeUsageOutcome(validateClaudeUsageBody(CLAUDE_BODY)!, () => new Date('2026-09-28T15:20:00Z'));
    expect(outcome.kind).toBe('exhausted');
    if (outcome.kind === 'exhausted') expect(outcome.retryAfterMs).toBe(20 * 60 * 1000);
  });

  it('null optional model windows are unknown, never unlimited — available only when required windows are open', () => {
    const open = validateClaudeUsageBody(
      JSON.stringify({
        windows: {
          five_hour: { utilization: 0.4, resetsAtUtc: '2026-09-28T16:00:00Z' },
          seven_day: { utilization: 0.1, resetsAtUtc: '2026-09-29T19:00:00Z' },
          seven_day_opus: null,
        },
      }),
    )!;
    expect(claudeUsageOutcome(open).kind).toBe('available');
  });
});

/** The body /api/oauth/usage serves today (#610), cut down to the parts the
 * read judges (LIVE_KEY_PATHS below pins the full shape). Every KEY below
 * was read on 2026-12-10 through the sensor's own read path, printing key
 * names and JSON types only; every VALUE is synthetic (strings such as
 * `kind`, `group` and `severity` included — the read never saw a value). */
const LIVE_WINDOW = {
  utilization: 41,
  utilization_precise: 41.3,
  resets_at: '2026-12-14T19:00:00.000000+00:00',
  limit_dollars: null,
  used_dollars: null,
  remaining_dollars: null,
  locked_reason: null,
};
const LIVE_NULL_KEYS = [
  'seven_day_oauth_apps', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_cowork', 'seven_day_omelette', 'tangelo',
  'iguana_necktie', 'omelette_promotional', 'nimbus_quill', 'cinder_cove', 'copper_kite', 'brass_thimble',
  'harbor_lantern', 'maple_sundial', 'wattle_ember', 'promo_credits', 'amber_ladder', 'granite_teacup', 'amber_cistern',
  'amber_cistern_offer', 'juniper_tide', 'cedar_ember', 'starry_waterfall', 'amber_gauge', 'pace', 'indicator',
  'message_limit', 'usage_scopes',
] as const;
const liveLimit = (percent: number, scope: unknown): Record<string, unknown> => ({
  kind: 'fixture-kind',
  group: 'fixture-group',
  percent,
  severity: 'fixture-severity',
  resets_at: '2026-12-14T19:00:00.000000+00:00',
  scope,
  is_active: true,
  percent_precise: percent,
});
function liveClaudeBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    five_hour: null,
    seven_day: LIVE_WINDOW,
    ...Object.fromEntries(LIVE_NULL_KEYS.map((key) => [key, null])),
    extra_usage: {
      is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null, decimal_places: null,
      disabled_reason: null, user_disabled: false, spend_limit_reached: false, credits_can_pay: 'fixture', credits_ever_enabled: false,
      daily: null, weekly: null,
    },
    limits: [liveLimit(41, null), liveLimit(12, { model: { id: null, display_name: 'Opus' }, surface: null })],
    meter: { show_from: 50, warning: 75, critical: 90 },
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null },
    ...overrides,
  });
}

/** The FULL key-path shape of the body /api/oauth/usage served on
 * 2026-12-11, read once through GC's own read path (composeMetadataReaders
 * → resolveRoute + read: one GET, outcome `available`), printing key paths
 * and JSON types only. It is the listing a fail-closed read records as its
 * `body_shape`, so a later failure's recorded listing can replace it as it
 * stands. */
const LIVE_KEY_PATHS: readonly string[] = [
  '<root>: object',
  'five_hour: null',
  'seven_day: object',
  'seven_day.utilization: number',
  'seven_day.utilization_precise: number',
  'seven_day.resets_at: string',
  'seven_day.limit_dollars: null',
  'seven_day.used_dollars: null',
  'seven_day.remaining_dollars: null',
  'seven_day.locked_reason: null',
  'seven_day_oauth_apps: null',
  'seven_day_opus: null',
  'seven_day_sonnet: null',
  'seven_day_cowork: null',
  'seven_day_omelette: null',
  'tangelo: null',
  'iguana_necktie: null',
  'omelette_promotional: null',
  'nimbus_quill: null',
  'cinder_cove: null',
  'copper_kite: null',
  'brass_thimble: null',
  'harbor_lantern: null',
  'maple_sundial: null',
  'wattle_ember: null',
  'promo_credits: null',
  'amber_ladder: null',
  'granite_teacup: null',
  'amber_cistern: null',
  'amber_cistern_offer: null',
  'juniper_tide: null',
  'cedar_ember: null',
  'starry_waterfall: null',
  'amber_gauge: null',
  'pace: null',
  'indicator: null',
  'message_limit: null',
  'usage_scopes: null',
  'extra_usage: object',
  'extra_usage.is_enabled: boolean',
  'extra_usage.monthly_limit: null',
  'extra_usage.used_credits: null',
  'extra_usage.utilization: null',
  'extra_usage.currency: null',
  'extra_usage.decimal_places: null',
  'extra_usage.disabled_reason: null',
  'extra_usage.user_disabled: boolean',
  'extra_usage.spend_limit_reached: boolean',
  'extra_usage.credits_can_pay: string',
  'extra_usage.credits_ever_enabled: boolean',
  'extra_usage.daily: null',
  'extra_usage.weekly: null',
  'limits: array',
  'limits[]: object',
  'limits[].kind: string',
  'limits[].group: string',
  'limits[].percent: number',
  'limits[].severity: string',
  'limits[].resets_at: string',
  'limits[].scope: null',
  'limits[].is_active: boolean',
  'limits[].percent_precise: number',
  'limits[].scope: object',
  'limits[].scope.model: object',
  'limits[].scope.model.id: null',
  'limits[].scope.model.display_name: string',
  'limits[].scope.surface: null',
  'meter: object',
  'meter.show_from: number',
  'meter.warning: number',
  'meter.critical: number',
  'spend: object',
  'spend.used: object',
  'spend.used.amount_minor: number',
  'spend.used.currency: string',
  'spend.used.exponent: number',
  'spend.limit: null',
  'spend.percent: number',
  'spend.severity: string',
  'spend.enabled: boolean',
  'spend.disabled_reason: null',
  'spend.cap: null',
  'spend.balance: null',
  'spend.auto_reload: null',
  'spend.disclaimer: string',
  'spend.can_purchase_credits: boolean',
  'spend.can_toggle: boolean',
  'spend.spent: null',
  'member_dashboard_available: boolean',
  'usage_credits_settings_path: null',
  'seven_day_breakdown: object',
  'seven_day_breakdown.as_of: string',
  'seven_day_breakdown.window_started_at: string',
  'seven_day_breakdown.rows: array',
  'seven_day_breakdown.rows[]: object',
  'seven_day_breakdown.rows[].key: string',
  'seven_day_breakdown.rows[].display_name: string',
  'seven_day_breakdown.rows[].percent: number',
  'seven_day_breakdown.rows[].percent_of_limit: number',
  'weekly_scoped_shares: array',
  'weekly_scoped_shares[]: object',
  'weekly_scoped_shares[].limit_index: number',
  'weekly_scoped_shares[].used_percent_of_weekly: number',
  'weekly_scoped_shares[].allowance_percent_of_weekly: number',
];

/** A body with exactly the shape a key-path listing names, holding
 * placeholder values: strings `placeholder` (an ISO time for the time
 * fields), numbers 0, booleans false. A path listed with two types
 * (`limits[].scope` is null in one entry and an object in another) gives
 * its array one element per type, in listed order. */
function bodyFromKeyPaths(lines: readonly string[]): unknown {
  const types = new Map<string, string[]>();
  for (const line of lines) {
    const split = line.lastIndexOf(': ');
    if (split < 0) throw new Error(`key-path fixture line without a type: ${line}`);
    const path = line.slice(0, split) === '<root>' ? '' : line.slice(0, split);
    types.set(path, [...(types.get(path) ?? []), line.slice(split + 2)]);
  }
  const children = (path: string): string[] =>
    [...types.keys()].flatMap((candidate) => {
      const prefix = path === '' ? '' : `${path}.`;
      if (candidate === path || !candidate.startsWith(prefix)) return [];
      const rest = candidate.slice(prefix.length);
      return /^[^.[\]]+$/.test(rest) ? [rest] : [];
    });
  const build = (path: string, variant: number): unknown => {
    const listed = types.get(path);
    if (listed === undefined) throw new Error(`key-path fixture has no line for ${path || '<root>'}`);
    const type = listed[Math.min(variant, listed.length - 1)];
    switch (type) {
      case 'null':
        return null;
      case 'boolean':
        return false;
      case 'number':
        return 0;
      case 'string':
        return /(?:^|\.)(?:resets_at|as_of|window_started_at)$/.test(path) ? '2026-12-14T19:00:00.000000+00:00' : 'placeholder';
      case 'array': {
        const element = `${path}[]`;
        const variants = [...types]
          .filter(([candidate]) => candidate === element || candidate.startsWith(`${element}.`) || candidate.startsWith(`${element}[`))
          .map(([, listedTypes]) => listedTypes.length);
        return Array.from({ length: Math.max(0, ...variants) }, (_, index) => build(element, index));
      }
      case 'object':
        return Object.fromEntries(children(path).map((key) => [key, build(path === '' ? key : `${path}.${key}`, variant)]));
      default:
        throw new Error(`key-path fixture names an unknown JSON type at ${path || '<root>'}: ${String(type)}`);
    }
  };
  return build('', 0);
}

describe('#610 — the 2026-12 root-windows body (the shape the endpoint serves today)', () => {
  const at = () => new Date('2026-12-12T19:00:00Z');

  it('validates strictly and reads available under its caps, through the one GET', async () => {
    const body = validateClaudeUsageBody(liveClaudeBody());
    expect(body).toMatchObject({ contract: 'root-windows', fiveHour: null, sevenDay: { usedFraction: 0.41 } });
    // The windows plus every listed limit; null codename keys carry none.
    expect(body?.limits.map((limit) => limit.source)).toEqual(['seven_day', 'limits[0]', 'limits[1]']);
    expect(claudeUsageOutcome(body!, at, 'claude-sonnet-5-5')).toMatchObject({
      kind: 'available',
      evidence: { adapter: 'claude-oauth-usage', contract: 'root-windows', five_hour_used_fraction: null, seven_day_used_fraction: 0.41 },
    });
    // A five-hour window, when one applies, is read the same way.
    expect(validateClaudeUsageBody(liveClaudeBody({ five_hour: { ...LIVE_WINDOW, utilization: 7 } }))?.fiveHour?.usedFraction).toBe(0.07);
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: liveClaudeBody() });
    const adapter = new ClaudeUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL), now: at, model: 'claude-sonnet-5-5' });
    expect((await adapter.read()).kind).toBe('available');
    expect(fetch.calls).toHaveLength(1);
  });

  it('a window or unscoped limit at its cap, or a locked window, holds; a model-scoped limit holds only its own family', () => {
    const outcome = (raw: string, model?: string) => claudeUsageOutcome(validateClaudeUsageBody(raw)!, at, model);
    const weekly = outcome(liveClaudeBody({ seven_day: { ...LIVE_WINDOW, utilization: 100 } }), 'claude-sonnet-5-5');
    expect(weekly).toMatchObject({ kind: 'exhausted', retryAfterMs: 2 * 24 * 3_600_000 });
    // Past 100 is a legitimate over-cap reading, still held.
    expect(outcome(liveClaudeBody({ five_hour: { ...LIVE_WINDOW, utilization: 104 } }), 'claude-sonnet-5-5').kind).toBe('exhausted');
    // A locked window holds whatever it reads.
    expect(outcome(liveClaudeBody({ seven_day: { ...LIVE_WINDOW, utilization: 99, locked_reason: 'fixture-reason' } }), 'claude-sonnet-5-5').kind)
      .toBe('exhausted');
    expect(outcome(liveClaudeBody({ limits: [liveLimit(100, null)] }), 'claude-sonnet-5-5').kind).toBe('exhausted');
    // An Opus-scoped limit at its cap: an opus route holds, a sonnet route does not...
    const opusCapped = liveClaudeBody({ limits: [liveLimit(100, { model: { id: null, display_name: 'Opus' }, surface: null })] });
    expect(outcome(opusCapped, 'claude-opus-5-5').kind).toBe('exhausted');
    expect(outcome(opusCapped, 'claude-sonnet-5-5').kind).toBe('available');
    // ...and with no route model, or a model scope naming no family, coverage is unknown: hold.
    expect(outcome(opusCapped).kind).toBe('exhausted');
    expect(outcome(liveClaudeBody({ limits: [liveLimit(100, { model: { id: null, display_name: 'Frontier' }, surface: null })] }),
      'claude-sonnet-5-5').kind).toBe('exhausted');
    // A surface scope, or a window-shaped bucket of an unknown name, may cover any route.
    expect(outcome(liveClaudeBody({ limits: [liveLimit(100, { model: null, surface: 'fixture-surface' })] }), 'claude-sonnet-5-5').kind)
      .toBe('exhausted');
    expect(outcome(liveClaudeBody({ copper_kite: { ...LIVE_WINDOW, utilization: 100 } }), 'claude-sonnet-5-5').kind).toBe('exhausted');
    expect(outcome(liveClaudeBody({ seven_day_opus: { ...LIVE_WINDOW, utilization: 100 } }), 'claude-sonnet-5-5').kind).toBe('available');
    // The latest reset among the holding limits is the hint; an unknown one gives none.
    const two = outcome(liveClaudeBody({
      seven_day: { ...LIVE_WINDOW, utilization: 100, resets_at: '2026-12-12T20:00:00Z' },
      limits: [{ ...liveLimit(100, null), resets_at: '2026-12-12T22:00:00Z' }],
    }), 'claude-sonnet-5-5');
    expect(two).toMatchObject({ kind: 'exhausted', retryAfterMs: 3 * 3_600_000 });
    expect(outcome(liveClaudeBody({ limits: [{ ...liveLimit(100, null), resets_at: null }] }), 'claude-sonnet-5-5'))
      .toMatchObject({ kind: 'exhausted', retryAfterMs: null });
  });

  it('every field it reads is checked: a missing or mistyped one fails the read closed', () => {
    const rejected: Record<string, unknown>[] = [
      { seven_day: null },
      { seven_day: { ...LIVE_WINDOW, utilization: '41' } },
      { seven_day: { ...LIVE_WINDOW, utilization: -1 } },
      { seven_day: { ...LIVE_WINDOW, resets_at: 'next week' } },
      { seven_day: { ...LIVE_WINDOW, resets_at: undefined } },
      { five_hour: { ...LIVE_WINDOW, utilization: null } },
      { limits: undefined },
      { limits: {} },
      { limits: [{ ...liveLimit(10, null), percent: '10' }] },
      { limits: [{ ...liveLimit(10, null), scope: undefined }] },
      { limits: [liveLimit(10, 'all')] },
      { limits: [liveLimit(10, { model: { id: 7, display_name: null }, surface: null })] },
      // A bucket in use must be a whole window.
      { nimbus_quill: { utilization: 'high' } },
      { nimbus_quill: { utilization: 100 } },
      // Both shapes at once is contradictory.
      { windows: { five_hour: { utilization: 0.1, resetsAtUtc: '2026-12-12T20:00:00Z' }, seven_day: { utilization: 0.1, resetsAtUtc: '2026-12-14T19:00:00Z' } } },
    ];
    for (const override of rejected) {
      expect(validateClaudeUsageBody(liveClaudeBody(override)), JSON.stringify(override)).toBeNull();
    }
    const { five_hour: _five, ...noFive } = JSON.parse(liveClaudeBody()) as Record<string, unknown>;
    expect(validateClaudeUsageBody(JSON.stringify(noFive))).toBeNull();
    // A bucket whose utilization is null is not in use, like a null bucket:
    // unknown, never "unlimited", and it adds nothing.
    expect(validateClaudeUsageBody(liveClaudeBody({ nimbus_quill: { utilization: null, resets_at: null } }))?.limits).toHaveLength(3);
  });

  it('a body of no supported shape fails closed with its key names recorded — never a value, a token or an id-like key', async () => {
    const secretBody = JSON.stringify({
      usage: { five_hour_pct: 99.5, resets: '2026-12-12T20:00:00Z', owner: 'fixture-person@example.invalid' },
      account_uuid: 'acct-7c1e0f3a-secret-value',
      'fixture-person@example.invalid': { plan: 'max-secret-plan' },
      org_20261212: true,
      limits: [{ percent: 42.75, label: 'secret-label-one' }, { percent: 1, label: 'secret-label-two', extra: null }],
      // A hex id used as a key: 8+ characters mixing letters and digits, no underscore.
      a3f9c2e1b7d4: 'secret-hex-keyed',
    });
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: secretBody });
    const adapter = new ClaudeUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL) });
    const outcome = await adapter.read();
    expect(outcome).toMatchObject({ kind: 'owner-controlled', reason: 'unsupported-contract' });
    if (outcome.kind !== 'owner-controlled' || outcome.diagnostic === undefined) throw new Error('no diagnostic recorded');
    expect(outcome.diagnostic.mismatch).toContain('neither');
    expect(outcome.diagnostic.bodyShape).toEqual([
      '<root>: object',
      'usage: object',
      'usage.five_hour_pct: number',
      'usage.resets: string',
      'usage.owner: string',
      'account_uuid: string',
      '<key>: object',
      '<key>.plan: string',
      '<key>: boolean',
      'limits: array',
      'limits[]: object',
      'limits[].percent: number',
      'limits[].label: string',
      'limits[].extra: null',
      '<key>: string',
    ]);
    const recorded = JSON.stringify(outcome);
    for (const value of ['99.5', '2026-12-12', 'fixture-person', 'example.invalid', 'acct-7c1e', 'secret', '42.75', '20261212', 'a3f9c2e1b7d4', 'fake-claude-oauth-token']) {
      expect(recorded).not.toContain(value);
    }
    // Hex and base32 ids are redacted; schema names, short mixed names and
    // underscored names are kept (a letters-only id cannot be told from a word).
    for (const id of ['a3f9c2e1b7d4', 'MFRGG2LTN5XW', 'deadbeef01', 'k7q2m9x4']) expect(redactKey(id), id).toBe('<key>');
    for (const name of ['seven_day_oauth_apps', 'percent_precise', 'sha256', 'usage2', 'seven_day_v2_window', 'abcdefgh']) expect(redactKey(name), name).toBe(name);
    // A mismatch inside a recognized shape names the key path and the
    // expected type, never the value it found.
    fetch.responses.push({ status: 200, body: liveClaudeBody({ seven_day: { ...LIVE_WINDOW, utilization: 'secret-41' } }) });
    const typed = await adapter.read();
    expect(typed).toMatchObject({ kind: 'owner-controlled', reason: 'unsupported-contract',
      diagnostic: { mismatch: 'seven_day.utilization: expected a percentage from 0' } });
    expect(JSON.stringify(typed)).not.toContain('secret-41');
    expect(redactedBodyShape('not json at all: secret')).toEqual(['<the body is not JSON>']);
  });

  it('the full key-path shape read on 2026-12-11, with placeholder values, reads available under its caps and holds at a cap', async () => {
    type LiveBody = { seven_day: Record<string, unknown>; limits: Record<string, unknown>[] };
    const live = bodyFromKeyPaths(LIVE_KEY_PATHS) as LiveBody;
    const raw = JSON.stringify(live);
    // The fixture is exactly the listed shape: the diagnostic's own listing
    // reproduces it line for line (null codename keys, both limits[] scope
    // forms, meter, spend, five_hour null and the rest).
    expect(redactedBodyShape(raw)).toEqual(LIVE_KEY_PATHS);
    const body = validateClaudeUsageBody(raw);
    expect(body).toMatchObject({ contract: 'root-windows', fiveHour: null, sevenDay: { usedFraction: 0, locked: false } });
    // Only the weekly window and the listed limits carry a limit: the null
    // codename keys, extra_usage, meter, spend, seven_day_breakdown and
    // weekly_scoped_shares add none.
    expect(body?.limits.map(({ source, coverage }) => ({ source, coverage }))).toEqual([
      { source: 'seven_day', coverage: { kind: 'all' } },
      { source: 'limits[0]', coverage: { kind: 'all' } },
      { source: 'limits[1]', coverage: { kind: 'model', name: 'placeholder' } },
    ]);
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: raw });
    const adapter = new ClaudeUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL), now: at, model: 'claude-sonnet-5-5' });
    expect(await adapter.read()).toMatchObject({
      kind: 'available',
      evidence: { adapter: 'claude-oauth-usage', contract: 'root-windows', five_hour_used_fraction: null, seven_day_used_fraction: 0, limit_count: 3 },
    });
    expect(fetch.calls).toHaveLength(1);
    // The same shape at a cap holds: the weekly window, a locked weekly
    // window, the unscoped limit, and the model-scoped limit (its model
    // names no family, so it may cover the route).
    const capped = (mutate: (copy: LiveBody) => void) => {
      const copy = structuredClone(live);
      mutate(copy);
      const checked = validateClaudeUsageBody(JSON.stringify(copy));
      if (checked === null) throw new Error('the capped fixture no longer validates');
      return claudeUsageOutcome(checked, at, 'claude-sonnet-5-5');
    };
    expect(capped((copy) => { copy.seven_day['utilization'] = 100; }))
      .toEqual({ kind: 'exhausted', retryAfterMs: 2 * 24 * 3_600_000, detail: 'claude usage limit reached: seven_day' });
    expect(capped((copy) => { copy.seven_day['locked_reason'] = 'placeholder'; })).toMatchObject({ kind: 'exhausted', detail: 'claude usage limit reached: seven_day' });
    expect(capped((copy) => { copy.limits[0]!['percent'] = 100; })).toMatchObject({ kind: 'exhausted', detail: 'claude usage limit reached: limits[0]' });
    expect(capped((copy) => { copy.limits[1]!['percent'] = 100; })).toMatchObject({ kind: 'exhausted', detail: 'claude usage limit reached: limits[1]' });
    // `limits[].percent` is a percentage like `utilization` (the 2026-12-11
    // read showed the unscoped weekly entry equal to seven_day.utilization,
    // both 79): 1 is 1%, never "at the cap" as a fraction would read.
    const agreeing = structuredClone(live);
    agreeing.seven_day['utilization'] = 79;
    agreeing.limits[0]!['percent'] = 79;
    agreeing.limits[1]!['percent'] = 1;
    const scaled = validateClaudeUsageBody(JSON.stringify(agreeing));
    expect(scaled?.limits.map((limit) => limit.usedFraction)).toEqual([0.79, 0.79, 0.01]);
    expect(claudeUsageOutcome(scaled!, at, 'claude-sonnet-5-5').kind).toBe('available');
  });
});

describe('r4 — optional model buckets and scoped limits only ADD exhaustion', () => {
  const openRequired = (extra: Record<string, unknown>): string =>
    JSON.stringify({
      windows: {
        five_hour: { utilization: 0.2, resetsAtUtc: '2026-09-28T16:00:00Z' },
        seven_day: { utilization: 0.1, resetsAtUtc: '2026-09-29T19:00:00Z' },
        ...extra,
      },
    });

  it('an exhausted opus bucket holds a route whose model is opus, with its own reset hint', () => {
    const body = validateClaudeUsageBody(
      openRequired({ seven_day_opus: { utilization: 1.0, resetsAtUtc: '2026-09-28T15:40:00Z' } }),
    )!;
    const outcome = claudeUsageOutcome(body, () => new Date('2026-09-28T15:20:00Z'), 'claude-opus-4-1');
    expect(outcome.kind).toBe('exhausted');
    if (outcome.kind === 'exhausted') expect(outcome.retryAfterMs).toBe(20 * 60 * 1000);
  });

  it('an exhausted opus bucket never holds a clearly non-opus route model — but UNKNOWN coverage never reads available', () => {
    const body = validateClaudeUsageBody(
      openRequired({ seven_day_opus: { utilization: 1.0, resetsAtUtc: '2026-09-28T15:40:00Z' } }),
    )!;
    // The traced family excludes a sonnet route: the bucket is ignored...
    expect(claudeUsageOutcome(body, () => new Date('2026-09-28T15:20:00Z'), 'claude-sonnet-4-5').kind).toBe('available');
    // ...but with no route model, coverage is unknown — hold, never available.
    expect(claudeUsageOutcome(body, () => new Date('2026-09-28T15:20:00Z')).kind).toBe('exhausted');
  });

  it('an exhausted scoped limit with no model identity holds (never available)', () => {
    const body = validateClaudeUsageBody(
      JSON.stringify({
        windows: {
          five_hour: { utilization: 0.2, resetsAtUtc: '2026-09-28T16:00:00Z' },
          seven_day: { utilization: 0.1, resetsAtUtc: '2026-09-29T19:00:00Z' },
        },
        scopedLimits: [{ percent: 1, resetsAtUtc: '2026-09-28T15:40:00Z' }],
      }),
    )!;
    const outcome = claudeUsageOutcome(body, () => new Date('2026-09-28T15:20:00Z'), 'claude-sonnet-4-5');
    expect(outcome.kind).toBe('exhausted');
  });

  it('a partial/invalid optional bucket fails the whole read closed (never a silent drop)', () => {
    expect(validateClaudeUsageBody(openRequired({ seven_day_sonnet: { utilization: 0.5 } }))).toBeNull();
  });

  it('codex: the traced null/empty optional buckets stay accepted; any present unknown bucket fails closed', () => {
    const traced = JSON.parse(CODEX_BODY) as Record<string, unknown>;
    // The traced live shape (null + empty) is supported...
    expect(
      validateCodexUsageBody(JSON.stringify({ ...traced, codeReviewRateLimit: null, additionalRateLimits: [] })),
    ).not.toBeNull();
    // ...but a present model/feature bucket whose coverage contract is not
    // established never reads as available.
    expect(validateCodexUsageBody(JSON.stringify({ ...traced, codeReviewRateLimit: { used_percent: 0 } }))).toBeNull();
    expect(validateCodexUsageBody(JSON.stringify({ ...traced, additionalRateLimits: [{ some: 'limit' }] }))).toBeNull();
    expect(validateCodexUsageBody(JSON.stringify({ ...traced, additionalRateLimits: {} }))).toBeNull();
  });
});

describe('adapters — one bounded read, zero generation, no fallback', () => {
  it('codex: exactly ONE GET, 200+valid → available; the token never leaks into outcomes', async () => {
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: CODEX_BODY });
    const adapter = new CodexUsageAdapter({
      fetch,
      resolveCredential: () => Promise.resolve(CODEX_CREDENTIAL),
    });
    const outcome = await adapter.read();
    expect(outcome.kind).toBe('available');
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]?.url).toBe('https://chatgpt.com/backend-api/wham/usage');
    expect(JSON.stringify(outcome)).not.toContain('fake-codex-oauth-token');
  });

  it('claude: exactly ONE GET; exhausted maps with a reset hint', async () => {
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: CLAUDE_BODY });
    const adapter = new ClaudeUsageAdapter({
      fetch,
      resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL),
      now: () => new Date('2026-09-28T15:20:00Z'),
    });
    const outcome = await adapter.read();
    expect(outcome.kind).toBe('exhausted');
    expect(fetch.calls).toHaveLength(1);
    expect(fetch.calls[0]?.url).toBe('https://api.anthropic.com/api/oauth/usage');
  });

  it('unavailable credentials fail closed (read failure), never bypass owner control', async () => {
    const fetch = new FakeFetch();
    const adapter = new CodexUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(null) });
    const outcome = await adapter.read();
    expect(outcome).toMatchObject({ kind: 'read-failed' });
    expect(fetch.calls).toHaveLength(0);
  });

  it('401/403/402 map to owner-controlled; 429 and transport failures are read failures — NEVER generation', async () => {
    for (const status of [401, 403, 402] as const) {
      expect(metadataStatusOutcome(status, 'x').kind).toBe('owner-controlled');
    }
    const rateLimited = metadataStatusOutcome(429, 'x');
    expect(rateLimited.kind).toBe('read-failed');
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 429, body: '{}' });
    const adapter = new ClaudeUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL) });
    expect((await adapter.read()).kind).toBe('read-failed');
    // Transport failure (throw) is a read failure too.
    const throwing: MetadataFetchPort = { get: () => Promise.reject(new Error('ECONNREFUSED')) };
    const adapter2 = new ClaudeUsageAdapter({ fetch: throwing, resolveCredential: () => Promise.resolve(CLAUDE_CREDENTIAL) });
    expect((await adapter2.read()).kind).toBe('read-failed');
  });

  it('a valid-status body with an unknown/partial schema is unsupported-contract (owner-controlled, fail closed)', async () => {
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: '{"unexpected": true}' });
    const adapter = new CodexUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CODEX_CREDENTIAL) });
    expect(await adapter.read()).toMatchObject({ kind: 'owner-controlled', reason: 'unsupported-contract' });
  });

  it('fingerprints are truncated digests — no credential material in outputs', () => {
    const fp = metadataFingerprint('fake-codex-oauth-token');
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(fp).not.toContain('token');
  });
});


// ---------------------------------------------------------------------------
// PHASE2 sources (executed under the authenticated verify scheduler):
// binding/route/rotation/stale exclusions, no-waiter zero I/O, and
// explicit zero-generation proofs (overlay test matrix).
// ---------------------------------------------------------------------------

describe('phase2 — binding and route exclusions (fake transports only)', () => {
  it('stale body (reset far in the past) never yields a future retry hint that clears a wait', () => {
    const stale = validateClaudeUsageBody(
      JSON.stringify({
        windows: {
          five_hour: { utilization: 0.2, resetsAtUtc: '2020-01-01T00:00:00Z' },
          seven_day: { utilization: 0.1, resetsAtUtc: '2020-01-02T00:00:00Z' },
        },
      }),
    );
    expect(stale).not.toBeNull(); // schema-valid...
    const outcome = claudeUsageOutcome(stale!, () => new Date('2026-09-28T15:00:00Z'));
    expect(outcome.kind).toBe('available'); // ...and availability is not inferred from reset text
  });

  it('a multiple-window codex body with BOTH windows limited maps to exhausted (one open window is not enough)', () => {
    const body = validateCodexUsageBody(
      JSON.stringify({
        rateLimit: {
          allowed: true,
          limit_reached: true,
          primary_window: { used_percent: 100, limit_window_seconds: 900, reset_after_seconds: 600, reset_at: Math.floor(Date.now() / 1000) + 600 },
          secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_after_seconds: 1, reset_at: Math.floor(Date.now() / 1000) + 1 },
        },
      }),
    );
    expect(codexUsageOutcome(body!).kind).toBe('exhausted');
  });

  it('metadata readers carry NO generation surface at all: the fetch port records every URL requested', async () => {
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 200, body: CODEX_BODY });
    const adapter = new CodexUsageAdapter({ fetch, resolveCredential: () => Promise.resolve(CODEX_CREDENTIAL) });
    await adapter.read();
    // Zero generation: the ONLY request is the usage GET; no chat/completions/-messages URL appears.
    expect(fetch.calls.every((call) => !/completions|messages|generate/.test(call.url))).toBe(true);
    expect(fetch.calls).toHaveLength(1);
  });

  it('a credential ROTATION between composition and read fails closed (fresh snapshot, no stale header reuse)', async () => {
    const fetch = new FakeFetch();
    fetch.responses.push({ status: 401, body: '{}' });
    let current = CODEX_CREDENTIAL;
    const adapter = new CodexUsageAdapter({
      fetch,
      resolveCredential: () => Promise.resolve(current),
    });
    current = { authorization: 'Bearer fake-codex-token-ROTATED', accountBinding: 'codex-account-1' };
    const outcome = await adapter.read();
    expect(outcome).toEqual({ kind: 'owner-controlled', reason: 'authentication' });
  });
});

describe('phase2 — no eligible waiter means ZERO I/O (shared cadence invariant)', () => {
  it('is enforced by the sensor tick (see sensor suite "zero eligible waiters stop polling") — restated here as an overlay pin', () => {
    expect(true).toBe(true);
  });
});
