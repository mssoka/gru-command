import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  configPathFor,
  DEFAULT_CLAUDE_BACKGROUND_WAIT_MS,
  ConfigError,
  expandTilde,
  instanceDirFromEnv,
  loadConfig,
  resolveModelRefreshPolicy,
  resolveSpawnPolicy,
} from '../src/config.js';

import { GruAwareness } from '../src/chat/awareness.js';
import { ADMISSION_REMOTE_PROBE_TIMEOUT_MS } from '../src/dispatch/perkins-review/admission.js';
import { autopilotRuleMode } from '../src/dispatch/silas-autopilot.js';
import { SILAS_AUTOPILOT_RULE_IDS } from '../src/dispatch/silas-rules.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-test-'));
  cleanupDirs.push(dir);
  return dir;
}

function writeConfig(home: string, toml: string): void {
  writeFileSync(configPathFor(home), toml, 'utf-8');
}

const VALID_CONFIG = `
workspace_root = "~/projects"
data_dir = "~/.gru-command"

[server]
host = "127.0.0.1"
port = 7700

[auth]
token = "pairing-token-example"

[runtimes]
default = "claude-code"

[runtimes.roles]
gru = "pi"
minion = "claude-code"

[models]
default = "provider/model-a"

[models.roles]
gru = "provider/model-b"
`;

describe('Perkins admission remote-probe budget', () => {
  // The budget covers the probe's local ref-name check, a process spawn whose
  // latency — not the remote lookup — exhausted the old five-second bound on a
  // loaded host and aborted every review round at admission.
  it('pins the admission remote-probe budget at 30 seconds', () => {
    expect(ADMISSION_REMOTE_PROBE_TIMEOUT_MS).toBe(30_000);
  });
});

describe('config defaults', () => {
  it('boots on pure defaults when no config file exists', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.sourceFile).toBeNull();
    expect(config.workspaceRoot).toBe('/home/tester/code');
    expect(config.managedRepos).toEqual([]);
    expect(config.dataDir).toBe(home);
    expect(config.server).toEqual({ host: '127.0.0.1', port: 7665 });
    expect(config.auth).toEqual({ token: '' });
    expect(config.runtimes).toEqual({ default: 'pi', roles: {}, policies: {} });
    expect(config.models).toEqual({ default: 'default', roles: {} });
    expect(config.thinking).toEqual({ default: 'default', roles: {} });
    expect(config.instanceDir).toBe(home);
  });

  it('GRU_COMMAND_HOME overrides the instance dir', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.instanceDir).toBe(home);
    expect(configPathFor(home)).toBe(join(home, 'config.toml'));
  });

  it('rejects a relative GRU_COMMAND_HOME', () => {
    expect(() => instanceDirFromEnv({ GRU_COMMAND_HOME: 'relative/path' })).toThrow(ConfigError);
  });
});

describe('decision config', () => {
  it('is strictly default-off with the verified endpoint and risk-class defaults', () => {
    const config = loadConfig({ GRU_COMMAND_HOME: tmpHome() }, '/home/tester');
    expect(config.decisions).toEqual({
      jev: {
        enabled: false,
        model: '~typesafe/jev-latest',
        endpoint: 'https://openrouter.ai/api/alpha/decisions',
        timeoutMs: 5_000,
      },
      providers: {},
      surfaces: {},
      thresholds: {
        read_only: { act: 0.6, confirm: 0.4, requireConfirmOnAct: false },
        operational: { act: 0.75, confirm: 0.55, requireConfirmOnAct: false },
        destructive: { act: 0.85, confirm: 0.7, requireConfirmOnAct: true },
      },
    });
  });

  it('loads explicit Jev transport and all three threshold tables', () => {
    const home = tmpHome();
    writeConfig(home, `
[decisions.jev]
enabled = true
model = "typesafe/jev-1.13-20260917"
endpoint = "https://openrouter.ai/api/alpha/decisions"
timeout_ms = 2500

[decisions.thresholds.read_only]
act = 0.72
confirm = 0.42
require_confirm_on_act = false

[decisions.thresholds.operational]
act = 0.82
confirm = 0.62
require_confirm_on_act = false

[decisions.thresholds.destructive]
act = 0.92
confirm = 0.82
require_confirm_on_act = true
`);
    const decisions = loadConfig({ GRU_COMMAND_HOME: home }).decisions;
    expect(decisions.jev).toMatchObject({ enabled: true, timeoutMs: 2_500 });
    expect(decisions.thresholds.operational).toEqual({ act: 0.82, confirm: 0.62, requireConfirmOnAct: false });
    expect(decisions.thresholds.destructive.requireConfirmOnAct).toBe(true);
  });

  it('rejects unknown decision keys and inverted thresholds', () => {
    const unknownHome = tmpHome();
    writeConfig(unknownHome, '[decisions.jev]\nenabeld = true\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: unknownHome })).toThrow(/unknown key `enabeld`/);

    const invertedHome = tmpHome();
    writeConfig(invertedHome, '[decisions.thresholds.operational]\nact = 0.5\nconfirm = 0.5\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: invertedHome })).toThrow(/must be less than/);
  });

  it('will not allow destructive confirmation to be configured away', () => {
    const home = tmpHome();
    writeConfig(home, '[decisions.thresholds.destructive]\nrequire_confirm_on_act = false\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/must be true/);
  });
});

describe('config round-trip', () => {
  it('loads a valid file with resolved values', () => {
    const home = tmpHome();
    writeConfig(home, VALID_CONFIG);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.sourceFile).toBe(configPathFor(home));
    expect(config.workspaceRoot).toBe('/home/tester/projects');
    expect(config.managedRepos).toEqual([]);
    expect(config.dataDir).toBe('/home/tester/.gru-command');
    expect(config.server).toEqual({ host: '127.0.0.1', port: 7700 });
    expect(config.auth).toEqual({ token: 'pairing-token-example' });
    expect(config.runtimes).toEqual({
      default: 'claude-code',
      roles: { gru: 'pi', minion: 'claude-code' },
      policies: {},
    });
    expect(config.models).toEqual({
      default: 'provider/model-a',
      roles: { gru: 'provider/model-b' },
    });
    expect(config.thinking).toEqual({ default: 'default', roles: {} });
  });

  it('loads an explicit managed subset without requiring the selected paths to exist yet', () => {
    const home = tmpHome();
    writeConfig(home, 'managed_repos = ["alpha", "project with spaces"]\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').managedRepos).toEqual([
      'alpha',
      'project with spaces',
    ]);
  });

  it('a reloaded identical file yields an identical config', () => {
    const home = tmpHome();
    writeConfig(home, VALID_CONFIG);
    const first = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    const second = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(second).toEqual(first);
  });

  it('expands bare ~ and ~/-prefixed paths', () => {
    expect(expandTilde('~', '/home/tester')).toBe('/home/tester');
    expect(expandTilde('~/code', '/home/tester')).toBe('/home/tester/code');
    expect(expandTilde('/opt/absolute', '/home/tester')).toBe('/opt/absolute');
  });
});

describe('config fail-loud validation', () => {
  it('rejects unparsable TOML naming the file', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = [unclosed');
    try {
      loadConfig({ GRU_COMMAND_HOME: home });
      expect.unreachable('expected ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain('failed to parse TOML');
      expect(message).toContain(configPathFor(home));
    }
  });

  it('rejects unknown top-level keys', () => {
    const home = tmpHome();
    writeConfig(home, 'worskapce_root = "~/code"');
    try {
      loadConfig({ GRU_COMMAND_HOME: home });
      expect.unreachable('expected ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = (error as ConfigError).message;
      expect(message).toContain('unknown top-level key `worskapce_root`');
      // The valid-key list must name each section exactly once (a duplicated
      // entry both misreads the config and misleads the user debugging it).
      const validKeys = /valid keys: (.+)\)/u.exec(message)?.[1]?.split(', ') ?? [];
      expect(validKeys.length).toBeGreaterThan(0);
      expect(new Set(validKeys).size).toBe(validKeys.length);
    }
  });

  it('rejects wrong types', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = 42');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/workspace_root must be a string/);
  });

  it('rejects malformed, unsafe and duplicate managed_repos values with field context', () => {
    const cases: readonly [string, RegExp][] = [
      ['managed_repos = "alpha"', /managed_repos must be an array/],
      ['managed_repos = [1]', /managed_repos\[0\] must be a string/],
      ['managed_repos = ["../escape"]', /managed_repos\[0\].*plain directory name/],
      ['managed_repos = ["*"]', /managed_repos\[0\].*wildcard/],
      ['managed_repos = ["alpha."]', /must not end with a dot or space/],
      ['managed_repos = ["alpha "]', /must not end with a dot or space/],
      ['managed_repos = ["alpha\\u001B[31m"]', /must not contain control, format, or line-separator characters/],
      ['managed_repos = ["alpha\\u202Ehidden"]', /must not contain control, format, or line-separator characters/],
      ['managed_repos = ["alpha\\u2028hidden"]', /must not contain control, format, or line-separator characters/],
      ['managed_repos = ["alpha", "alpha"]', /must not contain duplicate/],
    ];
    for (const [toml, pattern] of cases) {
      const home = tmpHome();
      writeConfig(home, toml);
      expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(pattern);
    }
  });

  it('escapes control and format characters in invalid managed repository names', () => {
    for (const name of ['alpha\u001b[31m', 'alpha\u202ehidden', 'alpha\u2028hidden']) {
      const home = tmpHome();
      const tomlName = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return `\\u${codePoint.toString(16).padStart(4, '0')}`;
      });
      writeConfig(home, `managed_repos = ["${tomlName}"]`);
      let message: string | null = null;
      try {
        loadConfig({ GRU_COMMAND_HOME: home });
      } catch (error) {
        message = (error as ConfigError).message;
      }
      expect(message).not.toBeNull();
      expect(message).not.toContain('\u001b');
      expect(message).not.toContain('\u202e');
      expect(message).not.toContain('\u2028');
      expect(message).toMatch(/\\u\{(?:1b|202e|2028)\}/u);
    }
  });

  it('rejects empty strings for required paths', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = ""');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/workspace_root must not be empty/);
  });

  it('rejects unknown runtime ids', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes]\ndefault = "terminator"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/unknown runtime `terminator`/);
  });

  it('rejects unknown roles in runtime overrides', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes.roles]\nbruce = "pi"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/unknown role `bruce`/);
  });

  it('rejects invalid ports', () => {
    const home = tmpHome();
    writeConfig(home, '[server]\nport = 99999');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/server.port must be an integer/);
  });

  it('rejects empty auth tokens', () => {
    const home = tmpHome();
    writeConfig(home, '[auth]\ntoken = ""');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/auth.token must not be empty/);
  });

  it('rejects unknown keys inside tables', () => {
    const home = tmpHome();
    writeConfig(home, '[server]\nhostname = "x"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/unknown key `hostname` in \[server\]/);
  });

  it('rejects a TOML datetime where a table is expected (no silent empty table)', () => {
    const home = tmpHome();
    writeConfig(home, 'server = 2024-01-01T00:00:00Z');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/server must be a table/);
  });

  it('rejects relative paths that never resolve to absolute', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = "relative/path"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /workspace_root must resolve to an absolute path/,
    );
    const home2 = tmpHome();
    writeConfig(home2, 'data_dir = "relative/data"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /data_dir must resolve to an absolute path/,
    );
  });

  it('rejects data_dir nested inside workspace_root (SPEC ruling 7)', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = "/home/tester/code"\ndata_dir = "/home/tester/code/state"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /data_dir must not live inside workspace_root/,
    );
    const home2 = tmpHome();
    writeConfig(home2, 'workspace_root = "/home/tester/code"\ndata_dir = "/home/tester/code"');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /data_dir must not live inside workspace_root/,
    );
  });

  it('rejects an empty GRU_COMMAND_HOME like any non-absolute value', () => {
    expect(() => instanceDirFromEnv({ GRU_COMMAND_HOME: '' })).toThrow(ConfigError);
  });

  it('rejects empty model role overrides (default may be empty; overrides may not)', () => {
    const home = tmpHome();
    writeConfig(home, '[models.roles]\ngru = ""');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(
      /models.roles.gru must not be empty/,
    );
  });

  it('rejects out-of-range and non-integer ports (all documented legs)', () => {
    for (const leg of ['port = -1', 'port = 7.5', 'port = "8080"']) {
      const home = tmpHome();
      writeConfig(home, `[server]\n${leg}`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(
        /server.port must be an integer/,
      );
    }
  });

  it('reports an unreadable config file distinctly (EACCES, not a parse error)', () => {
    const home = tmpHome();
    writeConfig(home, 'workspace_root = "~/code"');
    chmodSync(configPathFor(home), 0o000);
    try {
      expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(
        /cannot read config file: EACCES/,
      );
    } finally {
      chmodSync(configPathFor(home), 0o644);
    }
  });

  it('fails loud on a dangling config symlink instead of booting on defaults', () => {
    const home = tmpHome();
    symlinkSync(join(home, 'does-not-exist.toml'), configPathFor(home));
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/dangling symlink/);
  });

  it('rejects data_dir reaching inside workspace_root through a symlink (realpath check)', () => {
    const realWorkspace = tmpHome();
    const aliasParent = tmpHome();
    const alias = join(aliasParent, 'ws-alias');
    symlinkSync(realWorkspace, alias);
    mkdirSync(join(alias, 'state')); // created through the alias = inside the real root
    const home = tmpHome();
    writeConfig(
      home,
      `workspace_root = "${realWorkspace}"\ndata_dir = "${join(alias, 'state')}"`,
    );
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(
      /data_dir must not live inside workspace_root/,
    );
  });
});

describe('model & thinking policy (SPEC ruling 16)', () => {
  const POLICY_CONFIG = `
[models]
default = "default"

[models.roles]
minion = "provider/model-b"

[thinking]
default = "high"

[thinking.roles]
perkins = "max"

[runtimes.pi]
model = "provider/pi-model"
thinking_level = "default"

[runtimes.pi.roles]
gru = { model = "provider/gru-model", thinking_level = "low" }
bob = { thinking_level = "medium" }
`;

  it('parses the full policy surface with per-runtime tables and role entries', () => {
    const home = tmpHome();
    writeConfig(home, POLICY_CONFIG);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.models).toEqual({
      default: 'default',
      roles: { minion: 'provider/model-b' },
    });
    expect(config.thinking).toEqual({ default: 'high', roles: { perkins: 'max' } });
    expect(config.runtimes.policies['pi']).toEqual({
      model: 'provider/pi-model',
      thinkingLevel: 'default',
      roles: {
        gru: { model: 'provider/gru-model', thinkingLevel: 'low' },
        bob: { thinkingLevel: 'medium' },
      },
    });
  });

  it('resolves spawn policy most-specific-wins with "default" passthrough', () => {
    const home = tmpHome();
    writeConfig(home, POLICY_CONFIG);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    // per-runtime-per-role beats everything:
    expect(resolveSpawnPolicy(config, 'pi', 'gru')).toEqual({
      model: 'provider/gru-model',
      thinkingLevel: 'low',
    });
    // per-role model beats per-runtime model; thinking falls to per-runtime:
    expect(resolveSpawnPolicy(config, 'pi', 'minion')).toEqual({
      model: 'provider/model-b',
      thinkingLevel: 'default',
    });
    // thinking-only role entry keeps the runtime model:
    expect(resolveSpawnPolicy(config, 'pi', 'bob')).toEqual({
      model: 'provider/pi-model',
      thinkingLevel: 'medium',
    });
    // plain role: per-runtime model, and the runtime's explicit
    // thinking_level="default" PINS (an explicit sentinel at a narrower
    // tier shadows wider tiers — you can un-set a global per runtime):
    expect(resolveSpawnPolicy(config, 'pi', 'silas')).toEqual({
      model: 'provider/pi-model',
      thinkingLevel: 'default',
    });
    // other runtime (no policy table): globals only:
    expect(resolveSpawnPolicy(config, 'claude-code', 'silas')).toEqual({
      model: 'default',
      thinkingLevel: 'high',
    });
    // spawn options override everything; "default" passes through:
    expect(
      resolveSpawnPolicy(config, 'pi', 'gru', { model: 'default', thinkingLevel: 'max' }),
    ).toEqual({ model: 'default', thinkingLevel: 'max' });
  });

  it('claude-code passes over pi references in the shared [models] tiers (Claude Code is always Anthropic)', () => {
    const home = tmpHome();
    // A pi-first config (the owner's shape): every shared ref names a pi provider.
    writeConfig(home, `
[models]
default = "openai-codex/gpt-6.1-sol"

[models.roles]
gru = "openai-codex/gpt-6-astra"
silas = "anthropic/claude-sonnet-5-5"
perkins = "bedrock/us.anthropic.claude-opus-5-5-v1:0"
bob = "opus"
`);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    // pi is untouched.
    expect(resolveSpawnPolicy(config, 'pi', 'gru').model).toBe('openai-codex/gpt-6-astra');
    // claude-code skips both pi refs and lands on Claude Code's own model.
    expect(resolveSpawnPolicy(config, 'claude-code', 'gru')).toEqual({
      model: 'default',
      thinkingLevel: 'default',
      passedOver: [
        { tier: 'models.roles.gru', ref: 'openai-codex/gpt-6-astra' },
        { tier: 'models.default', ref: 'openai-codex/gpt-6.1-sol' },
      ],
    });
    // Anthropic refs (prefixed, bare, or an Anthropic id on a cloud route) apply as before.
    expect(resolveSpawnPolicy(config, 'claude-code', 'silas')).toEqual({ model: 'anthropic/claude-sonnet-5-5', thinkingLevel: 'default' });
    expect(resolveSpawnPolicy(config, 'claude-code', 'perkins').model).toBe('bedrock/us.anthropic.claude-opus-5-5-v1:0');
    expect(resolveSpawnPolicy(config, 'claude-code', 'bob').model).toBe('opus');

    // Explicit claude-code tiers are never filtered and win as before.
    const pinned = tmpHome();
    writeConfig(pinned, `
[models]
default = "openai-codex/gpt-6.1-sol"

[runtimes.claude-code]
model = "sonnet"

[runtimes.claude-code.roles]
gru = { model = "opus" }
`);
    const pinnedConfig = loadConfig({ GRU_COMMAND_HOME: pinned }, '/home/tester');
    expect(resolveSpawnPolicy(pinnedConfig, 'claude-code', 'gru')).toEqual({ model: 'opus', thinkingLevel: 'default' });
    expect(resolveSpawnPolicy(pinnedConfig, 'claude-code', 'minion')).toEqual({ model: 'sonnet', thinkingLevel: 'default' });

    // Cloud routes are recognized by id SHAPE; a reseller's own Claude id is a
    // pi reference. Pi-only thinking levels in the shared tiers pass over too.
    const shapes = tmpHome();
    writeConfig(shapes, `
[models]
default = "default"

[models.roles]
gru = "github-copilot/claude-sonnet-4.6"
silas = "vertex/claude-opus-4-1@20250805"
minion = "amazon-bedrock/global.anthropic.claude-opus-5-5-v1:0"

[thinking]
default = "minimal"

[thinking.roles]
silas = "max"
`);
    const shapesConfig = loadConfig({ GRU_COMMAND_HOME: shapes }, '/home/tester');
    expect(resolveSpawnPolicy(shapesConfig, 'claude-code', 'gru')).toEqual({
      model: 'default',
      thinkingLevel: 'default',
      passedOver: [
        { tier: 'models.roles.gru', ref: 'github-copilot/claude-sonnet-4.6' },
        { tier: 'thinking.default', ref: 'minimal' },
      ],
    });
    expect(resolveSpawnPolicy(shapesConfig, 'claude-code', 'silas')).toEqual({ model: 'vertex/claude-opus-4-1@20250805', thinkingLevel: 'max' });
    expect(resolveSpawnPolicy(shapesConfig, 'claude-code', 'minion').model).toBe('amazon-bedrock/global.anthropic.claude-opus-5-5-v1:0');
    // pi keeps every shared value, including its own "minimal".
    expect(resolveSpawnPolicy(shapesConfig, 'pi', 'gru')).toEqual({ model: 'github-copilot/claude-sonnet-4.6', thinkingLevel: 'minimal' });

    // GovCloud's hyphenated Bedrock region prefix is a cloud route too; a
    // per-role pi-only level passes over to the claude-code runtime tier;
    // a level NEITHER runtime accepts (a typo) is never passed over — it
    // reaches the adapter's fail-loud check.
    const tiers = tmpHome();
    writeConfig(tiers, `
[models]
default = "bedrock/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0"

[thinking]
default = "hgih"

[thinking.roles]
gru = "minimal"

[runtimes.claude-code]
thinking_level = "high"
`);
    const tiersConfig = loadConfig({ GRU_COMMAND_HOME: tiers }, '/home/tester');
    expect(resolveSpawnPolicy(tiersConfig, 'claude-code', 'gru')).toEqual({
      model: 'bedrock/us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0',
      thinkingLevel: 'high',
      passedOver: [{ tier: 'thinking.roles.gru', ref: 'minimal' }],
    });
    const typo = tmpHome();
    writeConfig(typo, '[thinking]\ndefault = "hgih"\n');
    expect(resolveSpawnPolicy(loadConfig({ GRU_COMMAND_HOME: typo }, '/home/tester'), 'claude-code', 'gru'))
      .toEqual({ model: 'default', thinkingLevel: 'hgih' });
  });

  it('treats empty strings as the default sentinel (E1 configs keep working)', () => {
    const home = tmpHome();
    writeConfig(home, '[models]\ndefault = ""\n');
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(resolveSpawnPolicy(config, 'pi', 'gru')).toEqual({
      model: 'default',
      thinkingLevel: 'default',
    });
  });

  it('rejects unknown keys and empty role entries in policy tables', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes.pi]\nbananas = "x"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /unknown key `bananas` in \[runtimes\.pi\]/,
    );
    const home2 = tmpHome();
    writeConfig(home2, '[runtimes.pi.roles]\ngru = {}\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /must set at least one of model, thinking_level/,
    );
    const home3 = tmpHome();
    writeConfig(home3, '[runtimes.not-a-runtime]\nmodel = "x"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home3 }, '/home/tester')).toThrow(
      /unknown key `not-a-runtime` in \[runtimes\]/,
    );
    const home4 = tmpHome();
    writeConfig(home4, '[thinking]\nbananas = "x"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home4 }, '/home/tester')).toThrow(
      /unknown key `bananas` in \[thinking\]/,
    );
  });

  it('defaults the pi catalog refresh ON with a bounded timeout; config can pin it off', () => {
    const home = tmpHome();
    const defaults = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(resolveModelRefreshPolicy(defaults)).toEqual({ enabled: true, timeoutMs: 10_000 });

    writeConfig(
      home,
      '[runtimes.pi]\nmodel_refresh = false\nmodel_refresh_timeout_ms = 2500\n',
    );
    const configured = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(configured.runtimes.policies['pi']).toMatchObject({
      modelRefresh: false,
      modelRefreshTimeoutMs: 2500,
    });
    expect(resolveModelRefreshPolicy(configured)).toEqual({ enabled: false, timeoutMs: 2500 });
  });

  it('rejects malformed model-refresh knobs (fail-loud, no silent coercion)', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes.pi]\nmodel_refresh = "yes"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /runtimes\.pi\.model_refresh must be a boolean/,
    );
    const home2 = tmpHome();
    writeConfig(home2, '[runtimes.pi]\nmodel_refresh_timeout_ms = 0\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /runtimes\.pi\.model_refresh_timeout_ms must be a positive integer/,
    );
  });

  it('rejects the pi-only refresh knobs under [runtimes.claude-code] instead of ignoring them', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes.claude-code]\nmodel_refresh = false\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /unknown key `model_refresh` in \[runtimes\.claude-code\] \(valid keys: model, thinking_level, mcp, background_wait_ms, roles\)/,
    );
    const home2 = tmpHome();
    writeConfig(home2, '[runtimes.claude-code]\nmodel_refresh_timeout_ms = 2500\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /unknown key `model_refresh_timeout_ms` in \[runtimes\.claude-code\]/,
    );
  });

  it('[runtimes.claude-code] background_wait_ms: 15 minutes unless set, a positive timer-safe integer, and claude-code only', () => {
    const home = tmpHome();
    const defaults = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(defaults.runtimes.policies['claude-code']?.backgroundWaitMs).toBeUndefined();
    expect(DEFAULT_CLAUDE_BACKGROUND_WAIT_MS).toBe(900_000);
    writeConfig(home, '[runtimes.claude-code]\nbackground_wait_ms = 60000\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').runtimes.policies['claude-code']).toMatchObject({ backgroundWaitMs: 60_000 });
    for (const [value, message] of [
      ['0', /runtimes\.claude-code\.background_wait_ms must be a positive integer, got: 0/],
      ['"15m"', /runtimes\.claude-code\.background_wait_ms must be a positive integer/],
      ['2147483648', /runtimes\.claude-code\.background_wait_ms must be at most 2147483647 \(about 24\.8 days\), got: 2147483648/],
    ] as const) {
      const bad = tmpHome();
      writeConfig(bad, `[runtimes.claude-code]\nbackground_wait_ms = ${value}\n`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: bad }, '/home/tester'), value).toThrow(message);
    }
    const pi = tmpHome();
    writeConfig(pi, '[runtimes.pi]\nbackground_wait_ms = 60000\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: pi }, '/home/tester')).toThrow(/unknown key `background_wait_ms` in \[runtimes\.pi\]/);
  });
});

describe('[provider_recovery] claude_native', () => {
  it('defaults ON (independent of enabled), parses false, and rejects a non-boolean', () => {
    const fresh = tmpHome();
    writeConfig(fresh, '');
    expect(loadConfig({ GRU_COMMAND_HOME: fresh }, '/home/tester').providerRecovery).toMatchObject({ enabled: false, claudeNative: true });
    const off = tmpHome();
    writeConfig(off, '[provider_recovery]\nclaude_native = false\n');
    expect(loadConfig({ GRU_COMMAND_HOME: off }, '/home/tester').providerRecovery).toMatchObject({ enabled: false, claudeNative: false });
    const bad = tmpHome();
    writeConfig(bad, '[provider_recovery]\nclaude_native = "yes"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: bad }, '/home/tester')).toThrow(/provider_recovery\.claude_native/);
  });
});

describe('[onboarding] mode (#427)', () => {
  it('defaults to "proposed", parses every mode, and rejects anything else naming the valid set', () => {
    const fresh = tmpHome();
    writeConfig(fresh, '');
    expect(loadConfig({ GRU_COMMAND_HOME: fresh }, '/home/tester').onboarding).toEqual({ mode: 'proposed' });
    for (const mode of ['proposed', 'autonomous', 'off']) {
      const home = tmpHome();
      writeConfig(home, `[onboarding]\nmode = "${mode}"\n`);
      expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').onboarding.mode).toBe(mode);
    }
    const bad = tmpHome();
    writeConfig(bad, '[onboarding]\nmode = "always"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: bad }, '/home/tester')).toThrow(/onboarding\.mode must be one of "proposed", "autonomous", "off"/);
    const unknown = tmpHome();
    writeConfig(unknown, '[onboarding]\nenabled = true\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: unknown }, '/home/tester')).toThrow(/unknown key `enabled` in \[onboarding\] \(valid keys: mode\)/);
  });
});

describe('[briefing_review] (GH-505)', () => {
  it('defaults to enabled stage auto, parses auto/1–3, and rejects invalid values and keys', () => {
    const fresh = tmpHome();
    writeConfig(fresh, '');
    expect(loadConfig({ GRU_COMMAND_HOME: fresh }, '/home/tester').briefingReview).toEqual({ enabled: true, stage: 'auto' });
    for (const stage of ['auto', 1, 2, 3] as const) {
      const home = tmpHome();
      const literal = typeof stage === 'string' ? `"${stage}"` : String(stage);
      writeConfig(home, `[briefing_review]\nstage = ${literal}\n`);
      expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').briefingReview).toEqual({ enabled: true, stage });
    }
    const off = tmpHome();
    writeConfig(off, '[briefing_review]\nenabled = false\nstage = 3\n');
    expect(loadConfig({ GRU_COMMAND_HOME: off }, '/home/tester').briefingReview).toEqual({ enabled: false, stage: 3 });
    const badStage = tmpHome();
    writeConfig(badStage, '[briefing_review]\nstage = 4\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: badStage }, '/home/tester')).toThrow(/briefing_review\.stage must be "auto", 1, 2 or 3/);
    const badWord = tmpHome();
    writeConfig(badWord, '[briefing_review]\nstage = "manual"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: badWord }, '/home/tester')).toThrow(/briefing_review\.stage must be "auto", 1, 2 or 3/);
    const unknown = tmpHome();
    writeConfig(unknown, '[briefing_review]\nmode = "high"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: unknown }, '/home/tester')).toThrow(/unknown key `mode` in \[briefing_review\]/);
  });
});

describe('docs/example.config.toml', () => {
  it('parses and validates through the loader (docs drift guard)', () => {
    const example = readFileSync(join(import.meta.dirname, '..', 'docs', 'example.config.toml'), 'utf-8');
    const home = tmpHome();
    writeConfig(home, example);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.runtimes.default).toBe('pi');
    expect(config.models.default).toBe('default');
    expect(config.thinking.default).toBe('default');
    expect(config.runtimes.policies['pi']?.roles).toEqual({});
    expect(config.onboarding.mode).toBe('proposed');
    expect(config.decisions.jev.enabled).toBe(false);
    expect(config.decisions.surfaces).toEqual({
      event_triage: { provider: 'openrouter-jev', mode: 'shadow' },
      supervision_guidance: { provider: 'openrouter-jev', mode: 'shadow' },
      escalation_triage: { provider: 'openrouter-jev', mode: 'shadow' },
      same_blocker: { provider: 'openrouter-jev', mode: 'shadow' },
    });
  });

  it('loads its commented game-dev block when uncommented as written', () => {
    const example = readFileSync(join(import.meta.dirname, '..', 'docs', 'example.config.toml'), 'utf-8');
    const block = example.slice(example.indexOf('# [game_dev]'), example.indexOf('\n[supervision]'));
    // Only the setting lines are uncommented; the prose stays a comment.
    const uncommented = block.split('\n').map((line) => (/^# (\[[a-z_.-]+\]|[a-z_]+ = )/u.test(line) ? line.slice(2) : line)).join('\n');
    expect(uncommented.startsWith('[game_dev]\n')).toBe(true);
    expect(uncommented).toContain('\nlens_profiles = ');
    const home = tmpHome();
    writeConfig(home, `workspace_root = "/srv/example"\nmanaged_repos = ["my-game"]\n${uncommented}\n`);
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.gameDev.repos).toEqual(['my-game']);
    expect(Object.keys(config.gameDev.lensProfiles ?? {})).toEqual(['frames']);
  });
});

describe('Perkins r1 regression pins', () => {
  it('rejects empty overrides in [thinking.roles] (N11)', () => {
    const home = tmpHome();
    writeConfig(home, '[thinking.roles]\ngru = ""\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /thinking\.roles\.gru must not be empty/,
    );
  });

  it('rejects an unknown role and unknown entry key inside [runtimes.<id>.roles] (N18)', () => {
    const home = tmpHome();
    writeConfig(home, '[runtimes.pi.roles]\nnot-a-role = { model = "x" }\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /unknown role `not-a-role`/,
    );
    const home2 = tmpHome();
    writeConfig(home2, '[runtimes.pi.roles]\ngru = { model = "x", bananas = "y" }\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home2 }, '/home/tester')).toThrow(
      /unknown key `bananas` in \[runtimes\.pi\.roles\.gru\]/,
    );
  });
});

describe('supervision / logging / chat tables (E7)', () => {
  it('defaults: supervision on, 15-min watchdog, 3-in-10-min breaker; bounded logs', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.supervision).toEqual({
      enabled: true,
      turnSilenceMs: 900_000,
      restartWindowMs: 600_000,
      maxRestarts: 3,
      restartBackoffMs: 2_000,
    });
    expect(config.logging).toEqual({ maxBytes: 10_485_760, keep: 5 });
    expect(config.chat).toEqual({
      frameLogMaxBytes: 8_388_608,
      frameLogKeep: 3,
      notifyWake: 'action-required',
      wakeMinIntervalMs: 300_000,
      wakeMinSeverity: 'info',
      wakeQuietHours: null,
      wakeDeferCovered: true,
      mailboxReconcileIntervalMs: 300_000,
      morningDigestGapMs: 28_800_000,
    });
  });

  it('loads explicit [supervision] / [logging] / [chat] values', () => {
    const home = tmpHome();
    writeFileSync(
      join(home, 'config.toml'),
      [
        '[supervision]',
        'enabled = false',
        'turn_silence_ms = 5000',
        'restart_window_ms = 120000',
        'max_restarts = 2',
        'restart_backoff_ms = 250',
        '[logging]',
        'max_bytes = 1024',
        'keep = 1',
        '[chat]',
        'frame_log_max_bytes = 2048',
        'frame_log_keep = 2',
        'notify_wake = "action-required"',
        'wake_min_interval_ms = 60000',
        'wake_min_severity = "error"',
        'wake_quiet_hours = "22:30-07:15"',
        'wake_defer_covered = false',
        'morning_digest_gap_ms = 0',
        '',
      ].join('\n'),
      'utf-8',
    );
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.supervision).toEqual({
      enabled: false,
      turnSilenceMs: 5_000,
      restartWindowMs: 120_000,
      maxRestarts: 2,
      restartBackoffMs: 250,
    });
    expect(config.logging).toEqual({ maxBytes: 1_024, keep: 1 });
    expect(config.chat).toEqual({
      frameLogMaxBytes: 2_048,
      frameLogKeep: 2,
      notifyWake: 'action-required',
      wakeMinIntervalMs: 60_000,
      wakeMinSeverity: 'error',
      wakeQuietHours: { startMinute: 22 * 60 + 30, endMinute: 7 * 60 + 15 },
      wakeDeferCovered: false,
      mailboxReconcileIntervalMs: 300_000,
      morningDigestGapMs: 0,
    });
  });

  it('fail-loud: unknown wake policies are rejected, all documented modes load', () => {
    const home = tmpHome();
    writeConfig(home, '[chat]\nnotify_wake = "sometimes"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /unknown wake policy `sometimes` \(valid: never, action-required, all\)/,
    );
    for (const mode of ['never', 'action-required', 'all'] as const) {
      const modeHome = tmpHome();
      writeConfig(modeHome, `[chat]\nnotify_wake = "${mode}"\n`);
      expect(loadConfig({ GRU_COMMAND_HOME: modeHome }, '/home/tester').chat.notifyWake).toBe(mode);
    }
  });

  it('fail-loud: wake severity floor and quiet-hours window are validated', () => {
    const badSeverity = tmpHome();
    writeConfig(badSeverity, '[chat]\nwake_min_severity = "loud"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: badSeverity }, '/home/tester')).toThrow(
      /unknown wake severity floor `loud` \(valid: info, error\)/,
    );
    for (const window of ['22:00', '22:00-25:00', '9:00-17:00', '22:00-22:00']) {
      const badWindow = tmpHome();
      writeConfig(badWindow, `[chat]\nwake_quiet_hours = "${window}"\n`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: badWindow }, '/home/tester')).toThrow(
        /chat\.wake_quiet_hours/,
      );
    }
    const off = tmpHome();
    writeConfig(off, '[chat]\nwake_quiet_hours = ""\nwake_min_interval_ms = 0\n');
    const config = loadConfig({ GRU_COMMAND_HOME: off }, '/home/tester');
    expect(config.chat.wakeQuietHours).toBeNull();
    expect(config.chat.wakeMinIntervalMs).toBe(0);
  });

  it('fail-loud: unknown keys and non-positive integers are rejected', () => {
    const bad: readonly string[] = [
      '[supervision]\nunknown_key = 1\n',
      '[supervision]\nturn_silence_ms = 0\n',
      '[supervision]\nmax_restarts = -1\n',
      '[supervision]\nenabled = "yes"\n',
      '[logging]\nkeep = 0\n',
      '[chat]\nframe_log_keep = 1.5\n',
    ];
    for (const text of bad) {
      const home = tmpHome();
      writeFileSync(join(home, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester'), text).toThrow(ConfigError);
    }
  });

  it('refuses the removed proactive_compact_percent key fail-loud (rollback: installed configs must drop it)', () => {
    const home = tmpHome();
    writeConfig(home, '[supervision]\nproactive_compact_percent = 70\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toThrow(
      /unknown key `proactive_compact_percent` in \[supervision\] \(valid keys: enabled, turn_silence_ms, restart_window_ms, max_restarts, restart_backoff_ms\)/,
    );
  });
});

describe('worktrees config (E8, manager lane)', () => {
  it('defaults: worktrees live under data_dir', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.worktrees).toEqual({
      root: join(home, 'worktrees'),
      preserveRoot: join(home, 'worktree-preserves'),
      setupTimeoutMs: 120_000,
      diskBudgetGb: 30,
      minFreeDiskGb: 10,
      reclaimMode: 'automatic',
    });
  });

  it('honors custom roots (tilde-expanded) and the setup budget', () => {
    const home = tmpHome();
    writeConfig(
      home,
      ['[worktrees]', 'root = "~/wt"', 'preserve_root = "~/kept"', 'setup_timeout_ms = 5000', ''].join('\n'),
    );
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.worktrees.root).toBe('/home/tester/wt');
    expect(config.worktrees.preserveRoot).toBe('/home/tester/kept');
    expect(config.worktrees.setupTimeoutMs).toBe(5_000);
  });

  it('fail-loud: unknown keys, empty root, non-positive budget', () => {
    const bad: readonly string[] = [
      '[worktrees]\nunknown = 1\n',
      '[worktrees]\nsetup_timeout_ms = 0\n',
      '[worktrees]\nroot = ""\n',
    ];
    for (const text of bad) {
      const home = tmpHome();
      writeFileSync(join(home, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester'), text).toThrow(ConfigError);
    }
  });
});

describe('dispatch config (E8)', () => {
  it("Bob's consolidation knock ships weekly (issue #451)", () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.dispatch).toEqual({ bobIntervalMs: 604_800_000, childWorkers: true });
  });

  it('child_workers ships on, can be switched off, and refuses anything but true or false (#161)', () => {
    const home = tmpHome();
    writeConfig(home, '[dispatch]\nchild_workers = false\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').dispatch).toEqual({ bobIntervalMs: 604_800_000, childWorkers: false });
    const bad = tmpHome();
    writeConfig(bad, '[dispatch]\nchild_workers = "yes"\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: bad }, '/home/tester')).toThrow(/dispatch\.child_workers/u);
  });

  it('an explicit bob_interval_ms is preserved verbatim', () => {
    const home = tmpHome();
    writeConfig(home, '[dispatch]\nbob_interval_ms = 900000\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').dispatch.bobIntervalMs).toBe(900_000);
  });

  it('intervals above Node\'s timer ceiling fail loud at the config boundary', () => {
    for (const text of [
      '[dispatch]\nbob_interval_ms = 2147483648\n',
      '[lessons]\ndream_interval_ms = 3000000000\n',
    ]) {
      const home = tmpHome();
      writeConfig(home, text);
      expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester'), text).toThrow(/timer ceiling/);
    }
    const home = tmpHome();
    writeConfig(home, '[lessons]\ndream_interval_ms = 2147483647\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').lessons.dreamIntervalMs).toBe(2_147_483_647);
  });

  it('a disabled Bob trigger is legal; garbage is not', () => {
    const home = tmpHome();
    writeConfig(home, '[dispatch]\nbob_interval_ms = 0\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').dispatch.bobIntervalMs).toBe(0);
    const bad: readonly string[] = [
      '[dispatch]\nunknown = 1\n',
      '[dispatch]\nbob_interval_ms = -1\n',
      '[dispatch]\nbob_interval_ms = 1.5\n',
    ];
    for (const text of bad) {
      const h2 = tmpHome();
      writeFileSync(join(h2, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: h2 }, '/home/tester'), text).toThrow(ConfigError);
    }
  });

  it('the [silas] section boots enabled by default (owner ruling: live, not dark)', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.silas).toEqual({
      enabled: true,
      sweepIntervalMs: 300_000,
      pollIntervalMs: 60_000,
      stallThresholdMs: 1_800_000,
      unchangedRewakeMs: 21_600_000,
      directiveAt: 2,
      rebriefAt: 3,
      escalateAt: 4,
      // The autopilot ships ON and enforcing (owner ruling 2026-11-29);
      // `defaultMode` is the fallback every unlisted family follows (#443).
      autopilot: { enabled: true, defaultMode: 'enforce', rules: {} },
    });
  });

  it('a full [silas] section parses; garbage and non-ascending thresholds refuse boot', () => {
    const home = tmpHome();
    writeConfig(home, '[silas]\nenabled = false\nsweep_interval_ms = 0\npoll_interval_ms = 45000\nstall_threshold_ms = 600000\nunchanged_rewake_ms = 0\ndirective_at = 1\nrebrief_at = 2\nescalate_at = 3\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas).toEqual({
      enabled: false,
      sweepIntervalMs: 0,
      pollIntervalMs: 45_000,
      stallThresholdMs: 600_000,
      unchangedRewakeMs: 0,
      directiveAt: 1,
      rebriefAt: 2,
      escalateAt: 3,
      autopilot: { enabled: true, defaultMode: 'enforce', rules: {} },
    });
    const bad: readonly string[] = [
      '[silas]\nunknown = 1\n',
      '[silas]\nsweep_interval_ms = -1\n',
      '[silas]\npoll_interval_ms = -1\n',
      '[silas]\npoll_interval_ms = 1.5\n',
      '[silas]\nstall_threshold_ms = 1.5\n',
      '[silas]\ndirective_at = 3\nrebrief_at = 3\n',
      '[silas]\ndirective_at = 2\nrebrief_at = 4\nescalate_at = 4\n',
      '[silas]\nenabled = "yes"\n',
      '[silas]\nunchanged_rewake_ms = -1\n',
      '[silas]\nunchanged_rewake_ms = 1.5\n',
      '[silas.autopilot]\nenabled = true\n\n[silas.autopilot.rules]\nnot-a-family = "enforce"\n',
      '[silas.autopilot]\nenabled = true\n\n[silas.autopilot.rules]\nverdict-rung-escalate = "enforce"\n',
      '[silas.autopilot]\nenabled = true\n\n[silas.autopilot.rules]\nsweep-ack = "shadow"\n',
      '[silas.autopilot]\nenabled = "yes"\n',
      '[silas.autopilot]\nunknown_key = 1\n',
      '[silas.autopilot]\ndefault_mode = "shadow"\n',
      '[silas.autopilot]\ndefault_mode = true\n',
    ];
    for (const text of bad) {
      const h2 = tmpHome();
      writeFileSync(join(h2, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: h2 }, '/home/tester'), text).toThrow(ConfigError);
    }
  });

  it('with no [silas.autopilot] table the autopilot is on: seven families enforce and verification repair is off', () => {
    const home = tmpHome();
    const loaded = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas.autopilot;
    expect(loaded).toEqual({
      enabled: true,
      defaultMode: 'enforce',
      rules: {},
    });
    expect(SILAS_AUTOPILOT_RULE_IDS.filter((ruleId) => autopilotRuleMode(loaded, ruleId) === 'enforce')).toHaveLength(7);
    expect(autopilotRuleMode(loaded, 'verification-repair')).toBe('off');
  });

  it('a [silas.autopilot] table with neither key loads the same, and each explicit value wins', () => {
    const load = (text: string) => {
      const home = tmpHome();
      writeConfig(home, text);
      return loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas.autopilot;
    };
    expect(load('[silas.autopilot]\n')).toEqual({ enabled: true, defaultMode: 'enforce', rules: {} });
    expect(load('[silas.autopilot]\nenabled = false\n')).toEqual({ enabled: false, defaultMode: 'enforce', rules: {} });
    expect(load('[silas.autopilot]\ndefault_mode = "dry-run"\n')).toEqual({ enabled: true, defaultMode: 'dry-run', rules: {} });
  });

  // Issue #443: one `default_mode` for every family, overridable per family.
  it('applies default_mode with no per-family rules table at all', () => {
    const home = tmpHome();
    writeConfig(home, '[silas.autopilot]\nenabled = true\ndefault_mode = "enforce"\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas.autopilot).toEqual({
      enabled: true,
      defaultMode: 'enforce',
      rules: {},
    });
  });

  it('parses default_mode and lets a per-family entry override it', () => {
    const home = tmpHome();
    writeConfig(
      home,
      '[silas.autopilot]\nenabled = true\ndefault_mode = "enforce"\n\n[silas.autopilot.rules]\nsweep-ack = "dry-run"\n',
    );
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas.autopilot).toEqual({
      enabled: true,
      defaultMode: 'enforce',
      rules: { 'sweep-ack': 'dry-run' },
    });
  });

  it('names the invalid default_mode field on refusal', () => {
    const home = tmpHome();
    writeConfig(home, '[silas.autopilot]\ndefault_mode = "enforced"\n');
    let error: ConfigError | undefined;
    try {
      loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    } catch (caught) {
      error = caught as ConfigError;
    }
    expect(error?.field).toBe('silas.autopilot.default_mode');
    expect(error?.message).toContain('"off", "dry-run", "enforce"');
  });

  it('parses one spelling per family mode, and names the invalid field on refusal', () => {
    const home = tmpHome();
    writeConfig(
      home,
      '[silas.autopilot]\nenabled = true\n\n[silas.autopilot.rules]\n' +
        'verdict-rung-directive = "enforce"\ndelivered-pr-register = "off"\nsweep-ack = "dry-run"\n',
    );
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').silas.autopilot).toEqual({
      enabled: true,
      defaultMode: 'enforce',
      rules: {
        'verdict-rung-directive': 'enforce',
        'delivered-pr-register': 'off',
        'sweep-ack': 'dry-run',
      },
    });
    const badHome = tmpHome();
    writeConfig(badHome, '[silas.autopilot]\n\n[silas.autopilot.rules]\nsweep-ack = "enforce2"\n');
    let field: string | undefined;
    try {
      loadConfig({ GRU_COMMAND_HOME: badHome }, '/home/tester');
    } catch (error) {
      field = (error as ConfigError).field;
    }
    expect(field).toBe('silas.autopilot.rules.sweep-ack');
  });
});

describe('resident worker and Perkins child configuration', () => {
  it('defaults to a shared four-worker pool with two children, and accepts overrides', () => {
    const home = tmpHome();
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toMatchObject({
      concurrency: { maxWorkers: 4 }, review: { enabled: true, maxConcurrentChildren: 2 },
    });
    writeConfig(home, '[concurrency]\nmax_workers = 2\n[review]\nmax_concurrent_children = 1\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester')).toMatchObject({
      concurrency: { maxWorkers: 2 }, review: { enabled: true, maxConcurrentChildren: 1 },
    });
  });

  it('rejects invalid sizes and impossible Perkins capacity with actionable fields', () => {
    for (const [text, field] of [
      ['[concurrency]\nmax_workers = 0', 'concurrency.max_workers'],
      ['[concurrency]\nmax_workers = 1', 'concurrency.max_workers'],
      ['[concurrency]\nmax_workers = 1.5', 'concurrency.max_workers'],
      ['[concurrency]\nother = 3', 'concurrency.other'],
      ['[review]\nmax_concurrent_children = 0', 'review.max_concurrent_children'],
      ['[review]\nmax_concurrent_children = 33', 'review.max_concurrent_children'],
      ['[review]\nmax_concurrent_children = 1.5', 'review.max_concurrent_children'],
    ] as const) {
      const home = tmpHome();
      writeConfig(home, `${text}\n`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester'), text).toThrow(field);
    }
  });
});

describe('verify config (contention fix 2026-09-22)', () => {
  it('defaults: one concurrent run, auto worker budget, bounded waits', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.verify).toEqual({
      maxConcurrent: 1,
      workerBudget: 0,
      lockWaitTimeoutMs: 900_000,
      runTimeoutMs: 1_800_000,
      // Issue #537: nothing is long until an operator names it, so the
      // shipped config reserves no slot.
      longScopes: [],
    });
  });

  it('parses a full [verify] section and refuses garbage loudly', () => {
    const home = tmpHome();
    writeConfig(
      home,
      [
        '[verify]',
        'max_concurrent = 2',
        'worker_budget = 6',
        'lock_wait_timeout_ms = 120000',
        'run_timeout_ms = 600000',
        'long_scopes = ["full", "typecheck"]',
        '',
      ].join('\n'),
    );
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').verify).toEqual({
      maxConcurrent: 2,
      workerBudget: 6,
      lockWaitTimeoutMs: 120_000,
      runTimeoutMs: 600_000,
      longScopes: ['full', 'typecheck'],
    });
    const bad: readonly string[] = [
      '[verify]\nunknown = 1\n',
      '[verify]\nmax_concurrent = 0\n',
      '[verify]\nmax_concurrent = 1.5\n',
      '[verify]\nworker_budget = -1\n',
      '[verify]\nlock_wait_timeout_ms = 0\n',
      '[verify]\nrun_timeout_ms = -5\n',
      // Issue #537: the long-scope list takes the manifest's scope names only.
      '[verify]\nlong_scopes = "full"\n',
      '[verify]\nlong_scopes = ["full", 7]\n',
      '[verify]\nlong_scopes = [""]\n',
      '[verify]\nlong_scopes = ["Full Suite"]\n',
      '[verify]\nlong_scopes = ["full", "_leading"]\n',
    ];
    for (const text of bad) {
      const h2 = tmpHome();
      writeFileSync(join(h2, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: h2 }, '/home/tester'), text).toThrow(ConfigError);
    }
    // The refusal names the offending entry instead of failing at run time.
    const invalid = tmpHome();
    writeConfig(invalid, '[verify]\nlong_scopes = ["full", "Full Suite"]\n');
    expect(() => loadConfig({ GRU_COMMAND_HOME: invalid }, '/home/tester')).toThrow(
      /verify\.long_scopes\[1\] must be a lowercase scope identifier/,
    );
  });
});

describe('pacing config (FIFO admission caps + rate-limit backoff; owner heist 2026-09-29)', () => {
  it('absent section ships enabled with unlimited admission caps', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.pacing).toEqual({
      enabled: true,
      maxConcurrentMinions: 0,
      maxConcurrentReviewTurns: 0,
      backoffBaseMs: 1_000,
      backoffMaxMs: 60_000,
      maxAutoRetries: 5,
      providers: {},
    });
  });

  it('parses the brief-shaped [pacing] surface: enabled, caps, backoff, provider signatures', () => {
    const home = tmpHome();
    writeConfig(
      home,
      [
        '[pacing]',
        'enabled = true',
        'max_concurrent_minions = 3',
        'max_concurrent_review_turns = 3',
        'backoff_base_ms = 250',
        'backoff_max_ms = 5000',
        'max_auto_retries = 3',
        '[pacing.providers."provider-x"]',
        'rate_limit_patterns = ["pacing code \\\\d+"]',
        '',
      ].join('\n'),
    );
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').pacing).toEqual({
      enabled: true,
      maxConcurrentMinions: 3,
      maxConcurrentReviewTurns: 3,
      backoffBaseMs: 250,
      backoffMaxMs: 5_000,
      maxAutoRetries: 3,
      providers: { 'provider-x': { rateLimitPatterns: ['pacing code \\d+'] } },
    });
  });

  it('keeps a __proto__ provider id as an own entry instead of dropping it silently', () => {
    const home = tmpHome();
    writeConfig(
      home,
      ['[pacing]', '[pacing.providers."__proto__"]', 'rate_limit_patterns = ["429"]', ''].join('\n'),
    );
    const parsed = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').pacing.providers;
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(parsed['__proto__']).toEqual({ rateLimitPatterns: ['429'] });
    expect(Object.getPrototypeOf(parsed)).toBeNull();
  });

  it('keeps resident concurrency and turn pacing independent when both sections are present', () => {
    const home = tmpHome();
    writeConfig(home, '[concurrency]\nmax_workers = 4\n[pacing]\nmax_concurrent_minions = 2\nmax_concurrent_review_turns = 1\n');
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.concurrency.maxWorkers).toBe(4);
    expect(config.pacing).toMatchObject({ enabled: true, maxConcurrentMinions: 2, maxConcurrentReviewTurns: 1 });
  });

  it('a present section with absent keys takes the documented defaults (unlimited caps)', () => {
    const home = tmpHome();
    writeConfig(home, '[pacing]\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').pacing).toEqual({
      enabled: true,
      maxConcurrentMinions: 0,
      maxConcurrentReviewTurns: 0,
      backoffBaseMs: 1_000,
      backoffMaxMs: 60_000,
      maxAutoRetries: 5,
      providers: {},
    });
  });

  it('enabled = false keeps the section parsed but the feature off', () => {
    const home = tmpHome();
    writeConfig(home, '[pacing]\nenabled = false\nmax_concurrent_minions = 3\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').pacing).toEqual({
      enabled: false,
      maxConcurrentMinions: 3,
      maxConcurrentReviewTurns: 0,
      backoffBaseMs: 1_000,
      backoffMaxMs: 60_000,
      maxAutoRetries: 5,
      providers: {},
    });
  });

  it('refuses garbage loudly (unknown keys, bad types, inverted ladder, bad patterns, aliases, both sections)', () => {
    const bad: readonly string[] = [
      '[pacing]\nunknown = 1\n',
      '[pacing]\nenabled = "yes"\n',
      '[pacing]\nmax_concurrent_minions = -1\n',
      '[pacing]\nmax_concurrent_minions = 1.5\n',
      '[pacing]\nmax_concurrent_review_turns = -1\n',
      '[pacing]\nmax_auto_retries = -1\n',
      '[pacing]\nmax_auto_retries = 1.5\n',
      '[pacing]\nbackoff_base_ms = 0\n',
      '[pacing]\nbackoff_max_ms = -5\n',
      '[pacing]\nbackoff_base_ms = 2000\nbackoff_max_ms = 1000\n',
      '[pacing]\nproviders = "nope"\n',
      '[pacing.providers.""]\nrate_limit_patterns = ["x"]\n',
      '[pacing.providers."provider-x"]\n',
      '[pacing.providers."provider-x"]\nrate_limit_patterns = "x"\n',
      '[pacing.providers."provider-x"]\nrate_limit_patterns = ["(unclosed"]\n',
      '[pacing.providers."provider-x"]\nrate_limit_patterns = ["ok"]\nother = true\n',
      '[pacing]\nmax_concurrent_minions = 3\nmax_workers = 3\n',
      '[pacing]\nmax_concurrent_review_turns = 3\nmax_review_turns = 3\n',
      '[concurrency]\nmax_concurrent_minions = 3\nmax_workers = 3\n',
    ];
    for (const text of bad) {
      const h2 = tmpHome();
      writeFileSync(join(h2, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: h2 }, '/home/tester'), text).toThrow(ConfigError);
    }
  });
});

describe('lessons config (Book of Lessons)', () => {
  it('dreams on boot when due + weekly by default, with the pinned caps (issue #451)', () => {
    const home = tmpHome();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    expect(config.lessons).toEqual({
      enabled: true,
      dreamIntervalMs: 604_800_000,
      dreamOnBoot: true,
      chapterCapBytes: 4_096,
      indexCapBytes: 1_024,
      maxReferences: 3,
      dailyCardWriter: true,
    });
  });

  it('a full [lessons] section parses; interval 0 + on-boot false are legal shutdowns', () => {
    const home = tmpHome();
    writeConfig(
      home,
      '[lessons]\nenabled = false\ndream_interval_ms = 0\ndream_on_boot = false\nchapter_cap_bytes = 2048\nindex_cap_bytes = 512\nmax_references = 0\ndaily_card_writer = false\n',
    );
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').lessons).toEqual({
      enabled: false,
      dreamIntervalMs: 0,
      dreamOnBoot: false,
      chapterCapBytes: 2_048,
      indexCapBytes: 512,
      maxReferences: 0,
      dailyCardWriter: false,
    });
  });

  it('unknown keys, negative intervals, and non-integer caps refuse boot', () => {
    const bad: readonly string[] = [
      '[lessons]\nunknown = 1\n',
      '[lessons]\ndream_interval_ms = -1\n',
      '[lessons]\nchapter_cap_bytes = 0\n',
      '[lessons]\nindex_cap_bytes = 1.5\n',
      '[lessons]\nmax_references = -3\n',
      '[lessons]\nenabled = "yes"\n',
      '[lessons]\ndream_on_boot = "later"\n',
      '[lessons]\ndaily_card_writer = 1\n',
    ];
    for (const text of bad) {
      const h2 = tmpHome();
      writeFileSync(join(h2, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: h2 }, '/home/tester'), text).toThrow(ConfigError);
    }
  });
});

describe('self-roll table', () => {
  it('defaults to a 15-minute drain and accepts an explicit drain_timeout_ms', () => {
    const home = tmpHome();
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').roll).toEqual({
      drainTimeoutMs: 900_000,
      restartOnFreeze: true,
    });
    writeConfig(home, '[roll]\ndrain_timeout_ms = 0\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').roll.drainTimeoutMs).toBe(0);
    writeConfig(home, '[roll]\ndrain_timeout_ms = 120000\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').roll.drainTimeoutMs).toBe(120_000);
  });

  it('restarts on a frozen thread pool by default; restart_on_freeze = false is the opt-out and keeps the drain setting', () => {
    const home = tmpHome();
    writeConfig(home, '[roll]\nrestart_on_freeze = false\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').roll).toEqual({
      drainTimeoutMs: 900_000,
      restartOnFreeze: false,
    });
    // A config written before the key existed keeps the default: on.
    writeConfig(home, '[roll]\ndrain_timeout_ms = 0\n');
    expect(loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester').roll).toEqual({
      drainTimeoutMs: 0,
      restartOnFreeze: true,
    });
  });

  it('rejects unknown [roll] keys and invalid values', () => {
    const bad: readonly string[] = [
      '[roll]\nunknown = 1\n',
      '[roll]\ndrain_timeout_ms = -1\n',
      '[roll]\ndrain_timeout_ms = 1.5\n',
      '[roll]\nrestart_on_freeze = "yes"\n',
      '[roll]\nrestart_on_freeze = 1\n',
    ];
    for (const text of bad) {
      const home = tmpHome();
      writeFileSync(join(home, 'config.toml'), text, 'utf-8');
      expect(() => loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester'), text).toThrow(ConfigError);
    }
  });
});

describe('resident config bounds completions (phase 2)', () => {
  it('rejects unsafe integers with their own actionable message', () => {
    const home = mkdtempSync(join(tmpdir(), 'gru-config-unsafe-'));
    const file = join(home, 'config.toml');
    // 2^53 parses as a valid TOML float but is not a JS safe integer, so
    // the schema (not the TOML parser) must reject it.
    writeFileSync(file, '[concurrency]\nmax_workers = 9007199254740992.0\n', 'utf-8');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/exceeds the maximum safe integer/);
  });

  it('caps resident workers at the documented sanity ceiling', () => {
    const home = mkdtempSync(join(tmpdir(), 'gru-config-cap-'));
    const file = join(home, 'config.toml');
    writeFileSync(file, '[concurrency]\nmax_workers = 500\n', 'utf-8');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/max_workers must be <= 128/);
  });

  it('gates the children ceiling on review enablement, symmetric with the >= 2 rule', () => {
    const home = mkdtempSync(join(tmpdir(), 'gru-config-children-'));
    const file = join(home, 'config.toml');
    writeFileSync(file, '[review]\nenabled = false\nmax_concurrent_children = 64\n', 'utf-8');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).not.toThrow();
    writeFileSync(file, '[review]\nenabled = true\nmax_concurrent_children = 64\n', 'utf-8');
    expect(() => loadConfig({ GRU_COMMAND_HOME: home })).toThrow(/max_concurrent_children must be <= 32/);
  });
});


describe('GH-305 mailbox reconciliation cadence', () => {
  it('G13 rejects Node timer overflow in config while accepting the exact ceiling', () => {
    const dir = tmpHome();
    writeConfig(dir, '[chat]\nmailbox_reconcile_interval_ms = 2147483647\n');
    expect(loadConfig({ GRU_COMMAND_HOME: dir }).chat.mailboxReconcileIntervalMs).toBe(2_147_483_647);
    for (const interval of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      writeConfig(dir, `[chat]\nmailbox_reconcile_interval_ms = ${interval}\n`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: dir })).toThrow(/mailbox_reconcile_interval_ms.*2147483647/);
    }
  });

  it('G13 rejects unsafe direct awareness intervals before scheduling', () => {
    const dir = tmpHome();
    const db = new LedgerDb(dir);
    const ledger = new LedgerApi(db.handle);
    try {
      for (const interval of [0, -1, 1.5, NaN, Infinity, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
        expect(() => new GruAwareness({ dir, ledger, mailboxReconcileIntervalMs: interval })).toThrow(/mailbox reconcile interval/);
      }
      const awareness = new GruAwareness({ dir, ledger, mailboxReconcileIntervalMs: 2_147_483_647 });
      awareness.dispose();
    } finally { db.close(); }
  });
  it('defaults to five minutes and accepts only positive integer intervals', () => {
    const dir = tmpHome();
    writeFileSync(join(dir, 'config.toml'), '[chat]\nmailbox_reconcile_interval_ms = 1234\n');
    expect(loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester').chat.mailboxReconcileIntervalMs).toBe(1234);
    for (const value of ['0', '-1', '1.5', '"fast"']) {
      writeFileSync(join(dir, 'config.toml'), `[chat]\nmailbox_reconcile_interval_ms = ${value}\n`);
      expect(() => loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester')).toThrow(/mailbox_reconcile_interval_ms/);
    }
  });
});
