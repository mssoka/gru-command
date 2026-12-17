import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'smol-toml';
import { loadConfig, ROLES, RUNTIME_IDS } from '../src/config.js';
import { autopilotRuleMode } from '../src/dispatch/silas-autopilot.js';
import { SILAS_AUTOPILOT_RULE_IDS } from '../src/dispatch/silas-rules.js';
import { parseAnswers } from '../src/wizard/answers.js';
import { generateConfigToml } from '../src/wizard/steps.js';
import {
  CONFIG_ACTIVE_TABLES,
  CONFIG_SECTION_HEADERS,
  renderConfigDocBlock,
  RUNTIME_THINKING_LEVELS,
} from '../src/config-reference.js';

const repoRoot = join(import.meta.dirname, '..');
const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/** A PATH dir holding an executable `claude` stub so runs that default to Claude Code
 * do not depend on the host having the CLI installed. */
const claudeBin = tempDir('gru-command-claude-stub-');
writeFileSync(join(claudeBin, 'claude'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
const PATH_WITH_CLAUDE = `${claudeBin}:${process.env.PATH ?? ''}`;

function run(instance: string, args: readonly string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    [join(repoRoot, 'dist', 'cli', 'config-generate.js'), ...args],
    {
      env: {
        ...process.env,
        PATH: PATH_WITH_CLAUDE,
        ...env,
        GRU_COMMAND_HOME: instance,
      },
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    },
  );
}

describe('config-generate CLI', () => {
  it('config generation persists the explicit selected repository list', () => {
    const root = tempDir('gru-command-config-selected-');
    const workspace = join(root, 'workspace');
    for (const name of ['alpha', 'gamma']) mkdirSync(join(workspace, name, '.git'), { recursive: true });
    const answers = parseAnswers(JSON.stringify({ workspace_root: workspace, repos: ['alpha', 'gamma'] }));
    const text = generateConfigToml({ answers, instanceDir: join(root, 'instance') });
    expect((parse(text) as Record<string, unknown>).managed_repos).toEqual(['alpha', 'gamma']);
  });

  it('writes the complete teaching config to the actual application read path', () => {
    const root = tempDir('gru-command-config-generate-');
    const instance = join(root, 'instance');
    const result = run(instance);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const file = join(instance, 'config.toml');
    const text = readFileSync(file, 'utf-8');
    const raw = parse(text) as Record<string, unknown>;

    expect(Object.keys(raw)).toEqual([
      'workspace_root',
      'managed_repos',
      'data_dir',
      'defaults_version',
      'server',
      'auth',
      'runtimes',
      'models',
      'thinking',
      'supervision',
      'logging',
      'chat',
      'worktrees',
      'dispatch',
      'lessons',
      'silas',
      'provider_recovery',
      'vector',
      'pr_media',
      'onboarding',
      'roll',
      'ledger',
      'concurrency',
      'review',
      'verify',
      'decisions',
    ]);
    for (const section of [
      '[server]',
      '[auth]',
      '[runtimes]',
      '[models]',
      '[thinking]',
      '[supervision]',
      '[logging]',
      '[chat]',
      '[worktrees]',
      '[dispatch]',
      '[lessons]',
    ]) {
      expect(text).toContain(section);
    }
    for (const role of ROLES) {
      expect(text).toContain(`# ${role} =`);
    }
    for (const runtime of RUNTIME_IDS) {
      expect(text).toContain(`[runtimes.${runtime}]`);
      expect(text).toContain(`[runtimes.${runtime}.roles]`);
    }
    expect(text).toContain('# This is the live file read from <instance>/config.toml');
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.sourceFile).toBe(file);
    expect(loaded.dataDir).toBe(instance);
    expect(loaded.managedRepos).toEqual([]);
    expect(loaded.models.default).toBe('default');
    expect(loaded.thinking.default).toBe('default');
    // Issue #451 headline default, pinned at the generator: a fresh install
    // ships with Bob's weekly knock (and the weekly dream) enabled.
    expect((raw.dispatch as Record<string, number>).bob_interval_ms).toBe(604_800_000);
    expect(loaded.dispatch.bobIntervalMs).toBe(604_800_000);
    expect(raw.lessons).toMatchObject({ dream_interval_ms: 604_800_000 });
    // Owner ruling 2026-11-15: a fresh install ships PR media on and
    // autonomous (docs/PR-MEDIA.md).
    expect(raw.pr_media).toEqual({ enabled: true, publish: 'autonomous' });
    expect(loaded.prMedia).toEqual({ enabled: true, publish: 'autonomous' });
    expect(loaded.lessons.dreamIntervalMs).toBe(604_800_000);
    expect(raw.concurrency).toMatchObject({ max_workers: 4 });
    expect(raw.review).toMatchObject({ max_concurrent_children: 2 });
    // #427: onboarding is proposed (FOR YOU cards) on a fresh install.
    expect(raw.onboarding).toEqual({ mode: 'proposed' });
    expect(loaded.onboarding.mode).toBe('proposed');
    expect(loaded.concurrency.maxWorkers).toBe(4);
    expect(loaded.review.maxConcurrentChildren).toBe(2);
    expect(loaded.supervision).toMatchObject({
      enabled: true,
      turnSilenceMs: 900_000,
      restartWindowMs: 600_000,
      maxRestarts: 3,
      restartBackoffMs: 2_000,
    });
  });

  it('emitted reference carries EVERY documented section plus the per-runtime semantics inline', () => {
    const root = tempDir('gru-command-config-docs-');
    const instance = join(root, 'instance');
    const result = run(instance);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const text = readFileSync(join(instance, 'config.toml'), 'utf-8');

    // CONFIG-AS-DOCS: the generated file IS the reference — every section
    // the source of truth documents must appear, IN THE PINNED ORDER
    // (commented example blocks count; a list/emission drift fails here).
    // Matching is line-anchored (root `key =` lines and exact `[table]`
    // lines) so in-text mentions like "[models]/[thinking]" inside
    // comments cannot masquerade as the section header.
    const lines = text.split('\n');
    let cursor = -1;
    const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const header of CONFIG_SECTION_HEADERS) {
      expect(text, header).toContain(header);
      const pattern = header.startsWith('[')
        ? new RegExp(`^#?\\s*${escapeRe(header)}$`)
        : new RegExp(`^#?\\s*${escapeRe(header)}\\s*=`);
      const at = lines.findIndex((line) => pattern.test(line.trim()));
      expect(at, `${header} present as a section line`).toBeGreaterThanOrEqual(0);
      expect(at, `${header} emission order`).toBeGreaterThan(cursor);
      cursor = at;
    }
    const raw = parse(text) as Record<string, unknown>;
    const walk = (path: string): unknown =>
      path.split('.').reduce<unknown>((acc, key) => {
        if (acc === null || typeof acc !== 'object') return undefined;
        return (acc as Record<string, unknown>)[key];
      }, raw);
    for (const table of CONFIG_ACTIVE_TABLES) {
      expect(walk(table), `active table [${table}]`).toBeDefined();
    }

    // Per-runtime thinking-level sets are stated IN the file (pi has
    // minimal; claude-code has ultracode + the effort mapping)...
    expect(text).toContain(`minimal | low | medium | high | xhigh | max`);
    expect(text).toContain(
      'low | medium | high | xhigh | max | ultracode (mapped to the CLI --effort; anything else fails loud at spawn naming the valid set)',
    );
    for (const runtime of RUNTIME_IDS) {
      expect(text).toContain(RUNTIME_THINKING_LEVELS[runtime].join(' | '));
    }
    // ...the model-reference rule (claude-code needs no provider; a prefix is stripped)...
    expect(text).toContain('claude-code is always Anthropic and needs no provider');
    expect(text).toContain('a provider segment, if present, is stripped for its --model flag');
    // ...the valid role list...
    expect(text).toContain('valid roles: gru, silas, minion, perkins, bob, margo');
    // ...the RUNTIMES.md pointer...
    expect(text).toContain('docs/RUNTIMES.md');
    // ...and the inline-table role example, with BOTH per-runtime blocks
    // shipped as commented examples (never enabled config).
    expect(text).toContain('Example: minion = { model = "default", thinking_level = "low" }');
    expect(text).toContain('# [runtimes.pi]');
    expect(text).toContain('# [runtimes.claude-code]');
    // Task profiles are game-dev only, nested under [game_dev.profiles.<name>].
    expect(text).toContain('# [game_dev.profiles.designer]');
    expect(text).not.toMatch(/^#?\s*\[profiles\./mu);
  });

  it('carries the [verify] scheduler teaching comments next to each key', () => {
    // Config-as-docs for the verification scheduler (owner ask
    // 2026-09-26): every key's comment must teach what the scheduler
    // actually does (validated against src/verify/scheduler.ts) — the
    // API-only scope, the worker-budget vs AI-agent distinction, and the
    // timeout semantics — so a comment drift fails here, not in the field.
    const root = tempDir('gru-command-config-verify-comments-');
    const instance = join(root, 'instance');
    const result = run(instance);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const text = readFileSync(join(instance, 'config.toml'), 'utf-8');
    // Section: API-only scope, cross-lane budget, NOT AI-agent counts.
    expect(text).toContain('through POST /api/verify');
    expect(text).toContain('across lanes/repos');
    expect(text).toContain('does not set AI-agent/reviewer counts');
    expect(text).toContain('not govern arbitrary commands run directly outside it');
    // max_concurrent: simultaneous commands, FIFO, not a worker count.
    expect(text).toContain('Maximum simultaneous verification commands; 1 serializes');
    expect(text).toContain('Not a per-command test-worker count');
    // long_scopes: the long class, the reserved slot, and the inert-at-1 rule.
    expect(text).toContain('Scope names whose runs are LONG');
    expect(text).toContain('ONE slot is kept for runs of every other');
    expect(text).toContain('is lent to a long scope instead of sitting idle');
    expect(text).toContain('admitted ahead of a waiting long one');
    expect(text).toContain('inert there');
    // worker_budget: test runners not AI agents; auto formula; split;
    // runner-settings enforcement, not an OS quota.
    expect(text).toContain('test-runner worker allowance across admitted runs, NOT AI');
    expect(text).toContain('max(1, OS-available CPU parallelism - 2)');
    expect(text).toContain('split across the effective concurrency');
    expect(text).toContain('vitest pool env vars + GRU_VERIFY_*');
    expect(text).toContain('not an OS CPU');
    // lock_wait_timeout_ms: queue deadline; fails the queued request only.
    expect(text).toContain('900000 = 15 minutes');
    expect(text).toContain('Expiry fails that queued request loud without');
    expect(text).toContain('starting it; the current holder is not terminated');
    // run_timeout_ms: post-start deadline; SIGTERM group, 5s grace, SIGKILL.
    expect(text).toContain('queue wait excluded');
    expect(text).toContain('1800000 = 30 minutes');
    expect(text).toContain("SIGTERMs");
    expect(text).toContain('5-second grace');
    expect(text).toContain('timed out / non-success');
    // Teaching comments never change the parsed [verify] values.
    const raw = parse(text) as { verify: Record<string, unknown> };
    expect(raw.verify).toEqual({
      max_concurrent: 1,
      long_scopes: [],
      worker_budget: 0,
      lock_wait_timeout_ms: 900000,
      run_timeout_ms: 1800000,
    });
  });

  it('a fresh config ships the Jev decisions block disabled, every surface in shadow', () => {
    const root = tempDir('gru-command-config-jev-fresh-');
    const instance = join(root, 'instance');
    const result = run(instance);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const decisions = (parse(readFileSync(join(instance, 'config.toml'), 'utf-8')) as {
      decisions: {
        jev: { enabled: boolean };
        surfaces: Record<string, { mode: string }>;
        thresholds: { destructive: { require_confirm_on_act: boolean } };
      };
    }).decisions;
    expect(decisions.jev.enabled).toBe(false);
    expect(Object.keys(decisions.surfaces).sort()).toEqual([
      'escalation_triage',
      'event_triage',
      'same_blocker',
      'supervision_guidance',
    ]);
    for (const surface of Object.values(decisions.surfaces)) expect(surface.mode).toBe('shadow');
    expect(decisions.thresholds.destructive.require_confirm_on_act).toBe(true);
  });

  /** Write `decisions` lines under a minimal prior config, run `--force`, and
   * return the loaded decisions before and after the regenerate. */
  function regenerateDecisions(label: string, decisions: readonly string[]) {
    const root = tempDir(`gru-command-config-jev-${label}-`);
    const instance = join(root, 'instance');
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'alpha', '.git'), { recursive: true });
    mkdirSync(instance, { recursive: true });
    writeFileSync(
      join(instance, 'config.toml'),
      [`workspace_root = ${JSON.stringify(workspace)}`, 'managed_repos = ["alpha"]', ...decisions, ''].join('\n'),
    );
    const before = loadConfig({ GRU_COMMAND_HOME: instance }, root).decisions;
    const result = run(instance, ['--force']);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    return { before, after: loadConfig({ GRU_COMMAND_HOME: instance }, root).decisions };
  }

  const FRESH_SHADOW_SURFACES = {
    event_triage: { provider: 'openrouter-jev', mode: 'shadow' },
    supervision_guidance: { provider: 'openrouter-jev', mode: 'shadow' },
    escalation_triage: { provider: 'openrouter-jev', mode: 'shadow' },
    same_blocker: { provider: 'openrouter-jev', mode: 'shadow' },
  };

  it('a --force re-run keeps every operator-set Jev value instead of resetting it', () => {
    const { before, after } = regenerateDecisions('rerun', [
      '[decisions.jev]',
      'enabled = true',
      'model = "jev \\"beta\\" \\\\b"',
      'timeout_ms = 9000',
      '[decisions.surfaces.event_triage]',
      'provider = "mine"',
      'mode = "enforce"',
      '[decisions.providers.mine]',
      'protocol = "systemone"',
      'endpoint = "http://127.0.0.1:8088/v1/systemone"',
      'model = "laya-421m"',
      'credential = "none"',
      'timeout_ms = 3000',
      'input_price_per_mtok = 0',
      '[decisions.thresholds.operational]',
      'act = 0.8',
      'confirm = 0.6',
    ]);
    expect(after).toEqual(before);
    expect(after.jev).toMatchObject({ enabled: true, model: 'jev "beta" \\b', timeoutMs: 9000 });
    expect(after.surfaces).toEqual({ event_triage: { provider: 'mine', mode: 'enforce' } });
    expect(after.providers['mine']?.inputPricePerMtok).toBe(0);
    expect(after.thresholds.operational).toMatchObject({ act: 0.8, confirm: 0.6 });
  });

  function expectConfiguredSurfacesKept(decisions: readonly string[], surfaces: Record<string, unknown>): void {
    const { before, after } = regenerateDecisions('configured', decisions);
    expect(after).toEqual(before);
    expect(after.surfaces).toEqual(surfaces);
  }

  it('a --force re-run keeps legacy Jev-on with no surfaces listed (never shadow)', () => {
    expectConfiguredSurfacesKept(['[decisions.jev]', 'enabled = true'], {});
  });

  it('a --force re-run keeps surfaces named while Jev is off (never shadow)', () => {
    expectConfiguredSurfacesKept(
      [
        '[decisions.jev]',
        'enabled = false',
        '[decisions.surfaces.event_triage]',
        'mode = "off"',
        '[decisions.surfaces.supervision_guidance]',
        'provider = "typesafe-direct"',
      ],
      { event_triage: { mode: 'off' }, supervision_guidance: { provider: 'typesafe-direct' } },
    );
  });

  it('a --force re-run keeps shorthand routing with no mode (never shadow)', () => {
    expectConfiguredSurfacesKept(
      ['[decisions.jev]', 'enabled = true', '[decisions.surfaces]', 'event_triage = "typesafe-direct"'],
      { event_triage: { provider: 'typesafe-direct' } },
    );
  });

  function expectFreshShadowSurfaces(decisions: readonly string[]): void {
    const { before, after } = regenerateDecisions('unconfigured', decisions);
    expect({ ...after, surfaces: before.surfaces }).toEqual(before);
    expect(after.surfaces).toEqual(FRESH_SHADOW_SURFACES);
  }

  it('a --force re-run over a config written before the Jev block shipped gets the shadow surfaces', () => {
    expectFreshShadowSurfaces([]);
  });

  it('a --force re-run with Jev switched off and no surfaces gets the shadow surfaces', () => {
    expectFreshShadowSurfaces([
      '[decisions.jev]',
      'enabled = false',
      'timeout_ms = 7000',
      '[decisions.providers.mine]',
      'protocol = "systemone"',
      'endpoint = "http://127.0.0.1:8088/v1/systemone"',
      'model = "laya-421m"',
      'credential = "none"',
      'timeout_ms = 3000',
      'input_price_per_mtok = 0',
      '[decisions.thresholds.read_only]',
      'act = 0.7',
      'confirm = 0.5',
    ]);
  });

  it('round trip: a --force re-run preserves user-set values and hand-tuned sections, with backup', () => {
    const root = tempDir('gru-command-config-roundtrip-');
    const instance = join(root, 'instance');
    const managed = join(root, 'managed');
    const state = join(root, 'custom-state');
    mkdirSync(instance, { recursive: true });
    const prior = [
      `workspace_root = ${JSON.stringify(managed)}`,
      'managed_repos = ["alpha", "gamma"]',
      `data_dir = ${JSON.stringify(state)}`,
      '[server]',
      'host = "192.168.1.23"',
      'port = 7700',
      '[auth]',
      'token = "prior-secret-token"',
      '[runtimes]',
      'default = "claude-code"',
      '[runtimes.roles]',
      'minion = "pi"',
      '[models.roles]',
      'gru = "provider/model-b"',
      '[thinking.roles]',
      'perkins = "max"',
      '[runtimes.claude-code]',
      'model = "anthropic/claude-x"',
      'thinking_level = "high"',
      'mcp = "project"',
      '[runtimes.claude-code.roles]',
      'minion = { thinking_level = "low" }',
      '[supervision]',
      'turn_silence_ms = 600000',
      '[dispatch]',
      'bob_interval_ms = 120000',
      '[concurrency]',
      'max_workers = 8',
      '[review]',
      'max_concurrent_children = 6',
      '[worktrees]',
      `root = ${JSON.stringify(join(root, 'lanes'))}`,
      '[provider_recovery]',
      'claude_native = false',
      '[onboarding]',
      'mode = "off"',
    ].join('\n');
    writeFileSync(join(instance, 'config.toml'), `${prior}\n`);

    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    const backup = forced.stdout.match(/Previous configuration backed up: (.+)/)?.[1]?.trim();
    expect(backup).toMatch(/config\.toml\.backup-\d{8}T\d{6}\d{3}Z$/);
    expect(readFileSync(backup!, 'utf-8')).toBe(`${prior}\n`); // old values never lost

    const text = readFileSync(join(instance, 'config.toml'), 'utf-8');
    const raw = parse(text) as Record<string, unknown>;
    // Prompted fields: existing values win over '{}' defaults (seeding).
    expect(raw.server).toMatchObject({ host: '192.168.1.23', port: 7700 });
    expect((raw.auth as { token: string }).token).toBe('prior-secret-token');
    expect((raw.runtimes as { default: string }).default).toBe('claude-code');
    // Unprompted sections/keys: preserved ACTIVE, never silently dropped.
    expect(raw.data_dir).toBe(state);
    expect(raw.managed_repos).toEqual(['alpha', 'gamma']);
    expect((raw.runtimes as { roles: Record<string, string> }).roles.minion).toBe('pi');
    expect((raw.models as { roles: Record<string, string> }).roles.gru).toBe('provider/model-b');
    expect((raw.thinking as { roles: Record<string, string> }).roles.perkins).toBe('max');
    const claudePolicy = (raw.runtimes as { 'claude-code': Record<string, unknown> })['claude-code'];
    expect(claudePolicy).toMatchObject({ model: 'anthropic/claude-x', thinking_level: 'high', mcp: 'project' });
    // An owner opt-out of Claude auto-recovery must survive regeneration.
    expect(raw.provider_recovery).toMatchObject({ claude_native: false });
    // So must a turned-off onboarding (#427).
    expect(raw.onboarding).toEqual({ mode: 'off' });
    expect(claudePolicy.roles).toMatchObject({ minion: { thinking_level: 'low' } });
    expect((raw.supervision as Record<string, number>).turn_silence_ms).toBe(600000);
    expect((raw.dispatch as Record<string, number>).bob_interval_ms).toBe(120000);
    expect(raw.concurrency).toMatchObject({ max_workers: 8 });
    expect(raw.review).toMatchObject({ max_concurrent_children: 6 });
    expect((raw.worktrees as Record<string, string>).root).toBe(join(root, 'lanes'));

    // Fail-loud-clean: the round-tripped file boots through the REAL loader.
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.workspaceRoot).toBe(managed); // seeded + preserved
    expect(loaded.managedRepos).toEqual(['alpha', 'gamma']);
    expect(loaded.server.host).toBe('192.168.1.23');
    expect(loaded.auth.token).toBe('prior-secret-token');
    expect(loaded.dispatch.bobIntervalMs).toBe(120000);
    expect(loaded.concurrency.maxWorkers).toBe(8);
    expect(loaded.review.maxConcurrentChildren).toBe(6);
    expect(loaded.worktrees.root).toBe(join(root, 'lanes'));
    expect(loaded.runtimes.policies['claude-code']?.mcp).toBe('project');
    expect(loaded.providerRecovery.claudeNative).toBe(false);
    expect(loaded.onboarding.mode).toBe('off');
  });

  it('round trip preserves active [game_dev] lens_profiles, nested profile overrides and custom profiles', () => {
    const root = tempDir('gru-command-config-game-dev-');
    const instance = join(root, 'instance');
    mkdirSync(instance, { recursive: true });
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'game-fixture', '.git'), { recursive: true });
    const prior = [
      `workspace_root = ${JSON.stringify(workspace)}`,
      'managed_repos = ["game-fixture"]',
      '[auth]',
      'token = "prior-token"',
      '[game_dev]',
      'repos = ["game-fixture"]',
      '[game_dev.lens_profiles]',
      'frames = "art-reviewer"',
      '[game_dev.profiles.designer]',
      'runtime = "pi"',
      'model = "my-provider/my-model"',
      'thinking_level = "high"',
      '[game_dev.profiles.art-reviewer]',
      'runtime = "claude-code"',
      'model = "opus"',
      'thinking_level = "high"',
    ].join('\n');
    writeFileSync(join(instance, 'config.toml'), `${prior}\n`);
    const result = run(instance, ['--force']);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const text = readFileSync(join(instance, 'config.toml'), 'utf-8');
    const raw = parse(text) as Record<string, unknown>;
    expect(raw.game_dev).toEqual({
      repos: ['game-fixture'],
      lens_profiles: { frames: 'art-reviewer' },
      profiles: {
        designer: { runtime: 'pi', model: 'my-provider/my-model', thinking_level: 'high' },
        'art-reviewer': { runtime: 'claude-code', model: 'opus', thinking_level: 'high' },
      },
    });
    expect(text).not.toMatch(/^#?\s*\[profiles\./mu);
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.gameDev.repos).toEqual(['game-fixture']);
    expect(loaded.gameDev.lensProfiles).toEqual({ frames: 'art-reviewer' });
    expect(loaded.profiles.designer).toEqual({ runtime: 'pi', model: 'my-provider/my-model', thinkingLevel: 'high' });
    expect(loaded.profiles['art-reviewer']).toMatchObject({ runtime: 'claude-code', model: 'opus', thinkingLevel: 'high' });
  });

  it('round trip preserves an active [pacing] section (caps + backoff, never silently dropped)', () => {
    const root = tempDir('gru-command-config-pacing-');
    const instance = join(root, 'instance');
    mkdirSync(instance, { recursive: true });
    const prior = [
      '[pacing]',
      'enabled = true',
      'max_concurrent_minions = 3',
      'max_concurrent_review_turns = 2',
      'backoff_base_ms = 250',
      'backoff_max_ms = 5000',
      'max_auto_retries = 2',
      '[pacing.providers."provider-x"]',
      'rate_limit_patterns = ["pacing code \\\\d+"]',
    ].join('\n');
    writeFileSync(join(instance, 'config.toml'), `${prior}\n`);

    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    const raw = parse(readFileSync(join(instance, 'config.toml'), 'utf-8')) as Record<string, unknown>;
    expect(raw.pacing).toMatchObject({
      max_concurrent_minions: 3,
      max_concurrent_review_turns: 2,
      backoff_base_ms: 250,
      backoff_max_ms: 5000,
      max_auto_retries: 2,
    });
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.pacing).toEqual({
      enabled: true,
      maxConcurrentMinions: 3,
      maxConcurrentReviewTurns: 2,
      backoffBaseMs: 250,
      backoffMaxMs: 5_000,
      maxAutoRetries: 2,
      providers: { 'provider-x': { rateLimitPatterns: ['pacing code \\d+'] } },
    });
  });

  it('round trip preserves [briefing_review] stage in both the auto string and numeric forms', () => {
    for (const [literal, expected] of [['"auto"', 'auto'], ['2', 2]] as const) {
      const root = tempDir('gru-command-config-briefing-review-');
      const instance = join(root, 'instance');
      mkdirSync(instance, { recursive: true });
      writeFileSync(join(instance, 'config.toml'), `[briefing_review]\nenabled = true\nstage = ${literal}\n`);
      const forced = run(instance, ['--force']);
      expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
      const raw = parse(readFileSync(join(instance, 'config.toml'), 'utf-8')) as Record<string, unknown>;
      expect(raw.briefing_review).toMatchObject({ enabled: true, stage: expected });
      expect(loadConfig({ GRU_COMMAND_HOME: instance }, root).briefingReview).toEqual({ enabled: true, stage: expected });
    }
  });

  it('round trip preserves disabled pacing independently of resident concurrency', () => {
    const root = tempDir('gru-command-config-pacing-independent-');
    const instance = join(root, 'instance');
    mkdirSync(instance, { recursive: true });
    const prior = '[concurrency]\nmax_workers = 6\n[pacing]\nenabled = false\nmax_concurrent_minions = 2\nmax_concurrent_review_turns = 2\nmax_auto_retries = 1';
    writeFileSync(join(instance, 'config.toml'), `${prior}\n`);
    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.concurrency.maxWorkers).toBe(6);
    expect(loaded.pacing).toMatchObject({ enabled: false, maxConcurrentMinions: 2, maxConcurrentReviewTurns: 2, maxAutoRetries: 1 });
  });

  it('round trip preserves the [silas.autopilot] policy tables (issue #243 R2-M3)', () => {
    const root = tempDir('gru-command-config-autopilot-');
    const instance = join(root, 'instance');
    mkdirSync(instance, { recursive: true });
    const prior = [
      '[silas]',
      'enabled = true',
      '[silas.autopilot]',
      'enabled = true',
      'default_mode = "enforce"',
      '[silas.autopilot.rules]',
      'verdict-rung-directive = "enforce"',
      'sweep-ack = "off"',
    ].join('\n');
    writeFileSync(join(instance, 'config.toml'), `${prior}\n`);
    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    const raw = parse(readFileSync(join(instance, 'config.toml'), 'utf-8')) as Record<string, unknown>;
    const silas = raw.silas as { autopilot: { enabled: boolean; default_mode: string; rules: Record<string, string> } };
    // The file had no verification-repair entry: the one written for it is
    // the mode it already had.
    const kept = { 'sweep-ack': 'off', 'verdict-rung-directive': 'enforce', 'verification-repair': 'off' };
    expect(silas.autopilot).toEqual({ enabled: true, default_mode: 'enforce', rules: kept });
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root);
    expect(loaded.silas.autopilot).toEqual({ enabled: true, defaultMode: 'enforce', rules: kept });
    // An owner who turned it on keeps it on.
    const written = readFileSync(join(instance, 'config.toml'), 'utf-8');
    expect(written).toContain('verification-repair = "off"');
    writeFileSync(join(instance, 'config.toml'), written.replace('verification-repair = "off"', 'verification-repair = "enforce"'));
    const again = run(instance, ['--force']);
    expect(again.status, `${again.stdout}\n${again.stderr}`).toBe(0);
    expect(loadConfig({ GRU_COMMAND_HOME: instance }, root).silas.autopilot.rules)
      .toEqual({ ...kept, 'verification-repair': 'enforce' });
  });

  it('data_dir is emitted ~-anchored for home-under instances (restore-on-new-machine portability)', () => {
    // Regression guard (Perkins R1 blocker 1): a machine-specific absolute
    // data_dir redirects all state to the OLD machine when the config is
    // restored elsewhere. The default home-under instance must emit the
    // portable ~-anchored form; only explicit outside-home
    // GRU_COMMAND_HOME setups may emit absolute paths.
    const fakeHome = tempDir('gru-command-fake-home-');
    const instance = join(fakeHome, '.gru-command');
    const out = run(instance, [], { HOME: fakeHome });
    expect(out.status, `${out.stdout}\n${out.stderr}`).toBe(0);
    expect(out.stdout).toContain('Wrote complete configuration');
    const text = readFileSync(join(instance, 'config.toml'), 'utf-8');
    expect(text).toContain('data_dir = "~/.gru-command"');
    expect(text).not.toContain(`data_dir = "${fakeHome}`);
    expect(text).toContain('re-anchors to'); // portability rationale inline
    // The portable form boots through the REAL loader against the fake home.
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance, HOME: fakeHome }, fakeHome);
    expect(loaded.dataDir).toBe(instance);
    // Round-trip: a preserved home-under data_dir stays ~-anchored too.
    const forced = run(instance, ['--force'], { HOME: fakeHome });
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    expect(readFileSync(join(instance, 'config.toml'), 'utf-8')).toContain(
      'data_dir = "~/.gru-command"',
    );
  });

  it('--force on a FRESH instance dir writes the config instead of throwing (Perkins R1 blocker 3)', () => {
    const root = tempDir('gru-command-config-force-fresh-');
    const instance = join(root, 'instance'); // no config.toml exists
    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    expect(forced.stdout).not.toContain('config changed after backup');
    expect(existsSync(join(instance, 'config.toml'))).toBe(true);
    expect(loadConfig({ GRU_COMMAND_HOME: instance }, root).sourceFile).toBe(
      join(instance, 'config.toml'),
    );
  });

  it('docs/CONFIG.md reference block is generated from the same source of truth (drift guard)', () => {
    const doc = readFileSync(join(repoRoot, 'docs', 'CONFIG.md'), 'utf-8');
    expect(doc).toContain('<!-- BEGIN GENERATED CONFIG REFERENCE');
    expect(doc).toContain('<!-- END GENERATED CONFIG REFERENCE -->');
    expect(doc).toContain(renderConfigDocBlock());
    expect(renderConfigDocBlock()).toContain('# stage = "auto"');
  });

  it('a fresh config turns the autopilot on and enforcing with verification repair off, and says how to change both', () => {
    const root = tempDir('gru-command-config-autopilot-default-');
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'alpha', '.git'), { recursive: true });
    const answers = parseAnswers(JSON.stringify({ workspace_root: workspace, repos: ['alpha'] }));
    const instance = join(root, 'instance');
    const generated = generateConfigToml({ answers, instanceDir: instance });
    const raw = parse(generated) as { silas: { autopilot: Record<string, unknown> } };
    expect(raw.silas.autopilot).toEqual({ enabled: true, default_mode: 'enforce', rules: { 'verification-repair': 'off' } });
    mkdirSync(instance, { recursive: true });
    writeFileSync(join(instance, 'config.toml'), generated);
    const loaded = loadConfig({ GRU_COMMAND_HOME: instance }, root).silas.autopilot;
    expect(loaded.rules).toEqual({ 'verification-repair': 'off' });
    expect(SILAS_AUTOPILOT_RULE_IDS.filter((ruleId) => autopilotRuleMode(loaded, ruleId) === 'enforce')).toHaveLength(7);
    const block = renderConfigDocBlock();
    const section = block.slice(block.indexOf('\n[silas.autopilot]\n'), block.indexOf('\n[provider_recovery]\n'));
    expect(section).toMatch(/^enabled = true$/mu);
    expect(section).toMatch(/^default_mode = "enforce"$/mu);
    expect(section).toContain('cost no model turn');
    expect(section).toContain('`enabled = false` turns all of it off');
    expect(section).toContain('"off" or "dry-run" under [silas.autopilot.rules]');
    expect(section).toMatch(/^verification-repair = "off"$/mu);
    // In plain words: why it ships off, and that default_mode does not reach it.
    const words = section.replace(/\n# /gu, ' ');
    expect(words).toContain('including runs that fail on purpose, so it stays off until it can tell them apart');
    expect(words).toContain('verification-repair stays off, whatever this says, until its own entry turns it on');
    expect(words).not.toContain('verification repairs');
  });

  it('the rendered config reference describes the conflict cascade as the fyi mechanical tier', () => {
    // The GitHub poll routes `github.pr-conflict` as fyi (mechanical tier,
    // Silas coordinates the integration). The generated reference must not
    // keep telling operators it is an action-required wake.
    const block = renderConfigDocBlock();
    expect(block).toContain('conflict cascades an fyi notification');
    expect(block).not.toContain('conflict cascades an action-required notification');
  });

  it('refuses overwrite without --force and creates a timestamped 0600 backup with force', () => {
    const root = tempDir('gru-command-config-force-');
    const instance = join(root, 'instance');
    expect(run(instance).status).toBe(0);
    const before = readFileSync(join(instance, 'config.toml'), 'utf-8');

    const refused = run(instance);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('without --force');
    expect(readFileSync(join(instance, 'config.toml'), 'utf-8')).toBe(before);

    const forced = run(instance, ['--force']);
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    const backup = forced.stdout.match(/Previous configuration backed up: (.+)/)?.[1]?.trim();
    expect(backup).toMatch(/config\.toml\.backup-\d{8}T\d{6}\d{3}Z$/);
    expect(statSync(backup!).mode & 0o777).toBe(0o600);
    expect(readFileSync(backup!, 'utf-8')).toBe(before);
  });
});

describe('config-generate: Claude Code is the default for new installs (#374)', () => {
  const runtimeOf = (instance: string) =>
    (parse(readFileSync(join(instance, 'config.toml'), 'utf-8')) as { runtimes: { default: string } }).runtimes.default;

  it('a fresh instance gets [runtimes] default = "claude-code" with an explanatory comment', () => {
    const instance = join(tempDir('gru-command-cg-fresh-'), 'instance');
    const result = run(instance);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(runtimeOf(instance)).toBe('claude-code');
    expect(readFileSync(join(instance, 'config.toml'), 'utf-8')).toContain('default for new installs');
  });

  it('--runtime pi still selects pi and needs no claude CLI', () => {
    const instance = join(tempDir('gru-command-cg-pi-'), 'instance');
    const result = run(instance, ['--runtime', 'pi'], { PATH: '/usr/bin:/bin' });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(runtimeOf(instance)).toBe('pi');
  });

  it('the generated docs/CONFIG.md reference shows Claude Code as the default too', () => {
    expect(renderConfigDocBlock()).toMatch(/^\[runtimes\]\n(?:#[^\n]*\n)*default = "claude-code"$/mu);
    expect(renderConfigDocBlock()).not.toMatch(/^default = "pi"$/mu);
  });

  it('missing claude CLI fails loud with the fix and the pi alternative, writing nothing', () => {
    const instance = join(tempDir('gru-command-cg-missing-'), 'instance');
    const result = run(instance, [], { PATH: '/usr/bin:/bin' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('`claude` was not found on PATH');
    expect(result.stderr).toContain('--runtime pi');
    expect(existsSync(join(instance, 'config.toml'))).toBe(false);
  });

  it('an existing pi config (and one with no [runtimes] table) is untouched by --force regeneration', () => {
    const instance = join(tempDir('gru-command-cg-existing-'), 'instance');
    expect(run(instance, ['--runtime', 'pi']).status).toBe(0);
    // No claude on PATH: the existing runtime is kept, so no CLI check applies.
    const forced = run(instance, ['--force'], { PATH: '/usr/bin:/bin' });
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0);
    expect(runtimeOf(instance)).toBe('pi');

    const legacy = join(tempDir('gru-command-cg-legacy-'), 'instance');
    mkdirSync(legacy, { recursive: true });
    const legacyWorkspace = join(tempDir('gru-command-cg-legacy-ws-'), 'ws');
    mkdirSync(legacyWorkspace, { recursive: true });
    writeFileSync(
      join(legacy, 'config.toml'),
      `workspace_root = ${JSON.stringify(legacyWorkspace)}\ndata_dir = ${JSON.stringify(join(legacy, 'data'))}\n`,
    );
    const legacyForced = run(legacy, ['--force'], { PATH: '/usr/bin:/bin' });
    expect(legacyForced.status, `${legacyForced.stdout}\n${legacyForced.stderr}`).toBe(0);
    expect(runtimeOf(legacy)).toBe('pi');
    expect(loadConfig({ GRU_COMMAND_HOME: legacy }, legacy).runtimes.default).toBe('pi');
  });
});

describe('issue #243 F-L1 empty-digest wording', () => {
  it('qualifies the empty-digest statement with the due-decision-recheck exception', () => {
    const block = renderConfigDocBlock();
    expect(block).toContain('empty digest never wakes on its own; a due decision recheck still');
    expect(block).not.toContain('empty digest never wakes). The wake prompt carries');
  });
});
