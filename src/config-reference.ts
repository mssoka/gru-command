import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { latestDefaultsVersion, STAMP_KEY } from './config-defaults.js';
import { decisionsConfigFor } from './decisions/config-template.js';
import {
  CLAUDE_CODE_THINKING_LEVELS,
  DEFAULT_CLAUDE_BACKGROUND_WAIT_MS,
  DEFAULT_CLAUDE_MCP_MODE,
  DEFAULT_DISPATCH_CONFIG,
  DEFAULT_LESSONS_CONFIG,
  DEFAULT_MODEL_REFRESH,
  DEFAULT_MODEL_REFRESH_TIMEOUT_MS,
  MODEL_DEFAULT_SENTINEL,
  PI_THINKING_LEVELS,
  ROLES,
  RUNTIME_IDS,
  SILAS_AUTOPILOT_BUILT_IN_MODES,
  tomlString,
  type GruCommandConfig,
  type Role,
  type SilasAutopilotRuleMode,
  type RuntimeId,
} from './config.js';

/**
 * THE single source of truth for the instance config reference.
 *
 * Four consumers render from this module so they cannot drift:
 *   1. the wizard's generated `~/.gru-command/config.toml` (config-as-docs:
 *      every documented section, every default filled in, one-line purpose
 *      comments, and inline examples),
 *   2. the generated reference block in docs/CONFIG.md
 *      (scripts/render-config-doc.mjs),
 *   3. the tests that pin the emitted file to the documented section list,
 *   4. the default-upgrade step, which copies the lines of a setting an
 *      existing file lacks from here, as comments (src/config-defaults.ts).
 */

/** Thinking levels accepted per runtime (docs/RUNTIMES.md). Anything else
 * fails loud at spawn naming the valid set. */
export const RUNTIME_THINKING_LEVELS: Readonly<Record<RuntimeId, readonly string[]>> = {
  pi: PI_THINKING_LEVELS,
  'claude-code': CLAUDE_CODE_THINKING_LEVELS,
};

export const MODEL_REFERENCE_NOTE =
  'pi takes an explicit "provider/model" reference as-is. ' +
  'claude-code is always Anthropic and needs no provider: use the CLI\'s own names ' +
  '("opus", "claude-opus-5-5"); a provider segment, if present, is stripped for its --model flag ' +
  '(bedrock-style dotted ids survive: "bedrock/us.anthropic.x" → "us.anthropic.x"); ' +
  'a shared [models] entry naming another provider is a pi reference that claude-code passes over, ' +
  'unless its id has an Anthropic cloud shape (Bedrock "[region.]anthropic.…", Vertex "claude-…@YYYYMMDD"); ' +
  'resellers serving Claude under their own ids ("github-copilot/claude-…") are passed over too, ' +
  'as is a pi-only shared [thinking] level ("minimal"). ' +
  'The literal "default" means the runtime\'s own configuration (SPEC ruling 16).';

export const ROLE_LIST_NOTE = `valid roles: ${ROLES.join(', ')}`;

export const RUNTIMES_DOC_POINTER =
  'Full per-runtime semantics (binding, session flags, effort mapping, resolution order): docs/RUNTIMES.md.';

/** Every documented section, in emission order. Root keys are bare names;
 * tables are their bracketed headers. A commented example block still
 * "contains" its header — example blocks are part of the reference. The
 * config-as-docs test pins BOTH presence and this exact order against the
 * emitted text. */
export const CONFIG_SECTION_HEADERS: readonly string[] = [
  'workspace_root',
  'managed_repos',
  'data_dir',
  'defaults_version',
  '[server]',
  '[auth]',
  '[env]',
  '[runtimes]',
  '[runtimes.roles]',
  '[models]',
  '[models.roles]',
  '[thinking]',
  '[thinking.roles]',
  '[runtimes.pi]',
  '[runtimes.pi.roles]',
  '[runtimes.claude-code]',
  '[runtimes.claude-code.roles]',
  '[game_dev]',
  '[game_dev.profiles.designer]',
  '[supervision]',
  '[pacing]',
  '[logging]',
  '[chat]',
  '[worktrees]',
  '[dispatch]',
  '[lessons]',
  '[silas]',
  '[provider_recovery]',
  '[vector]',
  '[pr_media]',
  '[onboarding]',
  '[roll]',
  '[ledger]',
  '[concurrency]',
  '[review]',
  '[merge]',
  '[merge.repos]',
  '[verify]',
  '[briefing_review]',
  '[decisions.jev]',
  '[decisions.surfaces.event_triage]',
  '[decisions.surfaces.supervision_guidance]',
  '[decisions.surfaces.escalation_triage]',
  '[decisions.surfaces.same_blocker]',
  '[decisions.providers.typesafe-direct]',
  '[decisions.providers.local]',
  '[decisions.thresholds.read_only]',
  '[decisions.thresholds.operational]',
  '[decisions.thresholds.destructive]',
];

/** Tables that must be ACTIVE (parseable) in every generated config —
 * the per-runtime blocks ship as commented examples instead. */
export const CONFIG_ACTIVE_TABLES: readonly string[] = [
  'server',
  'auth',
  'runtimes',
  'runtimes.roles',
  'models',
  'models.roles',
  'thinking',
  'thinking.roles',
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
  'decisions.jev',
  'decisions.thresholds',
];

export interface CompleteConfigValues {
  readonly instanceDir: string;
  readonly workspaceRoot: string;
  readonly managedRepos: readonly string[];
  readonly host: string;
  readonly port: number;
  readonly token: string;
  readonly runtime: RuntimeId;
  readonly model: string;
  readonly thinkingLevel: string;
  readonly roles: Readonly<Partial<Record<Role, RuntimeId>>>;
  /** Operator home — ~-anchors emitted state paths for portability.
   * Defaults to the process home. */
  readonly home?: string;
}

/**
 * Re-anchor an absolute state path under the operator's home to a `~`
 * form so a restored config re-anchors to the NEW machine's home
 * (restoring a machine-specific absolute path would redirect all state
 * to the old machine — the exact bug the portability ruling prohibits).
 * Paths outside the home (explicit GRU_COMMAND_HOME setups) are emitted
 * absolute by design and documented as such.
 */
export function portableStatePath(path: string, home: string = homedir()): string {
  if (path === home) return '~';
  if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

const inlineTableExample = (model: string): string =>
  `{ model = ${tomlString(model)}, thinking_level = "low" }`;

function runtimePolicyLines(
  runtime: RuntimeId,
  policy: GruCommandConfig['runtimes']['policies'][RuntimeId] | undefined,
  active: boolean,
): string[] {
  const c = active ? '' : '# ';
  const model = policy?.model;
  const thinking = policy?.thinkingLevel;
  const lines: string[] = [];
  lines.push(
    `${c}[runtimes.${runtime}]`,
    `${c}# Optional runtime-wide policy; omitted keys inherit [models]/[thinking].`,
    `${c}# Thinking levels accepted: ${RUNTIME_THINKING_LEVELS[runtime].join(' | ')}` +
      (runtime === 'claude-code'
        ? ' (mapped to the CLI --effort; anything else fails loud at spawn naming the valid set).'
        : '.'),
    `${c}# ${MODEL_REFERENCE_NOTE}`,
    `${c}# ${RUNTIMES_DOC_POINTER}`,
  );
  if (model !== undefined) lines.push(`${c}model = ${tomlString(model)}`);
  else lines.push(`${c}# model = ${tomlString(MODEL_DEFAULT_SENTINEL)}`);
  if (thinking !== undefined) lines.push(`${c}thinking_level = ${tomlString(thinking)}`);
  else lines.push(`${c}# thinking_level = ${tomlString(MODEL_DEFAULT_SENTINEL)}`);
  if (runtime === 'pi') {
    const refresh = policy?.modelRefresh;
    const refreshTimeout = policy?.modelRefreshTimeoutMs;
    lines.push(
      `${c}# On an unknown model, allow ONE bounded network catalog refresh before`,
      `${c}# failing; set false for a strictly offline catalog.`,
    );
    lines.push(
      refresh === undefined
        ? `${c}# model_refresh = ${DEFAULT_MODEL_REFRESH}`
        : `${c}model_refresh = ${refresh}`,
    );
    lines.push(
      refreshTimeout === undefined
        ? `${c}# model_refresh_timeout_ms = ${DEFAULT_MODEL_REFRESH_TIMEOUT_MS}`
        : `${c}model_refresh_timeout_ms = ${refreshTimeout}`,
    );
  }
  if (runtime === 'claude-code') {
    const mcp = policy?.mcp;
    lines.push(
      `${c}# MCP servers for non-review sessions: "none" = only the role's tools`,
      `${c}# (like pi); "project" = only the cwd's .mcp.json as committed at HEAD,`,
      `${c}# for roles with a shell; "user" = your own Claude MCP configuration,`,
      `${c}# connectors included, without prompts.`,
    );
    lines.push(
      mcp === undefined
        ? `${c}# mcp = ${tomlString(DEFAULT_CLAUDE_MCP_MODE)}`
        : `${c}mcp = ${tomlString(mcp)}`,
    );
    const backgroundWait = policy?.backgroundWaitMs;
    lines.push(
      `${c}# After an agent replies, how long its turn may wait on background work`,
      `${c}# it left running (a test run, a dev server). Each turn is its own CLI;`,
      `${c}# past this, or once a message arrives, GC stops that work and tells`,
      `${c}# the agent in its next ordinary turn.`,
      backgroundWait === undefined
        ? `${c}# background_wait_ms = ${DEFAULT_CLAUDE_BACKGROUND_WAIT_MS}`
        : `${c}background_wait_ms = ${backgroundWait}`,
    );
  }
  lines.push('', `${c}[runtimes.${runtime}.roles]`);
  lines.push(
    `${c}# Optional per-role inline tables (at least one field when uncommented).`,
    `${c}# Example: minion = ${inlineTableExample(model ?? MODEL_DEFAULT_SENTINEL)}`,
  );
  for (const role of ROLES) {
    const entry = policy?.roles[role];
    if (entry === undefined) {
      lines.push(`${c}# ${role} = ${inlineTableExample(MODEL_DEFAULT_SENTINEL)}`);
      continue;
    }
    const fields: string[] = [];
    if (entry.model !== undefined) fields.push(`model = ${tomlString(entry.model)}`);
    if (entry.thinkingLevel !== undefined) {
      fields.push(`thinking_level = ${tomlString(entry.thinkingLevel)}`);
    }
    lines.push(`${c}${role} = { ${fields.join(', ')} }`);
  }
  return lines;
}

/** `[env]` (#494): active when the preserved config sets names (a re-run
 * keeps them, values included, in this owner-only file), otherwise a
 * commented example. */
function envSection(preserved: GruCommandConfig | null | undefined): string[] {
  const entries = preserved?.env.entries() ?? [];
  return [
    entries.length > 0 ? '[env]' : '# [env]',
    '# Optional variables for the service and every process it starts, such as',
    '# a token a CLI the service runs reads. The service unit\'s own environment',
    '# wins for any name it sets (an empty value too); [env] fills the rest.',
    '# Literal strings, no expansion; GRU_* names and HOME are reserved. Read once per',
    '# boot: apply an edit with `gru restart`. Values are plaintext, so this',
    '# file must stay private to you (chmod 600; [env] values in a file others',
    '# can read are refused).',
    ...(entries.length > 0
      ? entries.map(([name, value]) => `${name} = ${tomlString(value)}`)
      : ['# GITLAB_TOKEN = "replace-locally"']),
  ];
}

/**
 * Render the complete config-as-reference. Values that have a concrete
 * runtime default are active; optional override keys ship as teaching
 * comments/examples because activating a placeholder would change
 * precedence. When `preserved` (the previously loaded, schema-valid
 * config) is given, every user-set value outside the wizard's prompts is
 * re-emitted ACTIVE — a re-run never silently drops user configuration.
 */
export function renderReferenceConfig(
  values: CompleteConfigValues,
  preserved?: GruCommandConfig | null,
): string {
  const lines: string[] = [
    '# Gru Command configuration.',
    '# This is the live file read from <instance>/config.toml — and it doubles',
    '# as the reference: every documented section is present with its default',
    '# and a one-line purpose comment. ' + RUNTIMES_DOC_POINTER,
    '# Edit values in place, then apply them with `gru restart`.',
    '',
    '# Shared project directory; it may also contain repositories Gru Command does not manage.',
    `workspace_root = ${tomlString(values.workspaceRoot)}`,
    '# Explicit project directory names relative to workspace_root; only these are managed.',
    '# An empty list manages none. Add names here deliberately, then run `gru restart`.',
    `managed_repos = [${values.managedRepos.map(tomlString).join(', ')}]`,
    '# Root: per-instance state. ~-anchored so a restored config re-anchors to',
    '# the NEW machine\'s home — an absolute machine-specific path would',
    '# redirect all state to the old machine on restore. Explicit',
    '# GRU_COMMAND_HOME setups emit their exact absolute dir by design.',
    `data_dir = ${tomlString(
      portableStatePath(preserved?.dataDir ?? values.instanceDir, values.home),
    )}`,
    '# New default settings this file has been checked against, applied at service start; leave this line as it is.',
    // A re-run keeps the file's own stamp: values it preserves are not yet checked.
    `${STAMP_KEY} = ${preserved?.defaultsVersion ?? latestDefaultsVersion()}`,
    '',
    '[server]',
    '# Bind address. Loopback is safest; use a LAN address (or 0.0.0.0 for all',
    '# interfaces) only on a trusted LAN. v1 has no TLS.',
    `host = ${tomlString(values.host)}`,
    '# Listen port; 0 chooses an ephemeral port. Integer 0–65535.',
    `port = ${values.port}`,
    '',
    '[auth]',
    '# Pairing token for authenticated browser/WebSocket access. Keep this file private.',
    `token = ${tomlString(values.token)}`,
    '',
    ...envSection(preserved),
    '',
    '[runtimes]',
    '# Session host runtime: "claude-code" (default for new installs) or "pi".',
    '# Existing installs keep whatever is set here; switch by editing this line.',
    `default = ${tomlString(values.runtime)}`,
    '',
    '[runtimes.roles]',
    `# Optional per-role runtime overrides (${ROLE_LIST_NOTE});`,
    '# omitted roles inherit runtimes.default.',
  ];
  const mergedRuntimeRoles: Partial<Record<Role, RuntimeId>> = {
    ...preserved?.runtimes.roles,
  };
  for (const role of ROLES) {
    if (values.roles[role] !== undefined) mergedRuntimeRoles[role] = values.roles[role];
  }
  for (const role of ROLES) {
    const selected = mergedRuntimeRoles[role];
    lines.push(
      selected === undefined
        ? `# ${role} = ${tomlString(values.runtime)}`
        : `${role} = ${tomlString(selected)}`,
    );
  }

  lines.push(
    '',
    '[models]',
    `# Default model reference. ${MODEL_REFERENCE_NOTE}`,
    `default = ${tomlString(values.model)}`,
    '',
    '[models.roles]',
    `# Optional per-role model overrides (${ROLE_LIST_NOTE});`,
    '# "default" means the runtime\'s own for that role. Per-runtime',
    '# inline-table overrides live under [runtimes.<id>.roles].',
  );
  for (const role of ROLES) {
    const override = preserved?.models.roles[role];
    lines.push(
      override === undefined
        ? `# ${role} = ${tomlString(MODEL_DEFAULT_SENTINEL)}`
        : `${role} = ${tomlString(override)}`,
    );
  }

  lines.push(
    '',
    '[thinking]',
    '# Default thinking level. "default" delegates to the runtime; explicit',
    `# levels are runtime-specific (${RUNTIME_IDS.map(
      (id) => `${id}: ${RUNTIME_THINKING_LEVELS[id].join('/')}`,
    ).join('; ')}).`,
    `default = ${tomlString(values.thinkingLevel)}`,
    '',
    '[thinking.roles]',
    `# Optional per-role thinking overrides (${ROLE_LIST_NOTE}); per-runtime`,
    '# inline-table overrides live under [runtimes.<id>.roles].',
  );
  for (const role of ROLES) {
    const override = preserved?.thinking.roles[role];
    lines.push(
      override === undefined
        ? `# ${role} = ${tomlString(MODEL_DEFAULT_SENTINEL)}`
        : `${role} = ${tomlString(override)}`,
    );
  }

  for (const runtime of RUNTIME_IDS) {
    const policy = preserved?.runtimes.policies[runtime];
    lines.push('', ...runtimePolicyLines(runtime, policy, policy !== undefined));
  }

  lines.push('', ...gameDevSection(preserved));

  const supervision = preserved?.supervision ?? {
    enabled: true,
    turnSilenceMs: 900_000,
    restartWindowMs: 600_000,
    maxRestarts: 3,
    restartBackoffMs: 2_000,
  };
  lines.push(
    '',
    '[supervision]',
    '# Agent watchdog and crash-loop breaker (see SUPERVISION.md).',
    `enabled = ${supervision.enabled}`,
    `# Open turn with no runtime event, no session growth, and no live tool = hung.`,
    `turn_silence_ms = ${supervision.turnSilenceMs}`,
    `# >= max_restarts within this rolling window trips the breaker.`,
    `restart_window_ms = ${supervision.restartWindowMs}`,
    `max_restarts = ${supervision.maxRestarts}`,
    `# Backoff base between failed restart rungs (doubles, capped at 60s).`,
    `restart_backoff_ms = ${supervision.restartBackoffMs}`,
  );
  // Preserve explicit pacing policy independently of residency settings.
  const pacing = preserved?.pacing;
  if (pacing !== undefined) {
    lines.push(
      '',
      '[pacing]',
      '# Provider pacing: FIFO admission caps for minion turns and Perkins',
      '# review turns, plus bounded automatic retry for the provider',
      '# rate-limit error class (HTTP 429, plain-language throttling and the',
      '# rate_limit token, so Claude Code\'s statusless "high load" off-switch is',
      '# retried too).',
      '# Queued waits are carried in the board snapshot data with the honest',
      '# reason; every automatic retry is recorded as a pacing.auto-retry',
      '# ledger event. Ledger vocabulary: pacing.queued, pacing.admitted,',
      '# pacing.wait-cancelled, pacing.queued-rollback, pacing.auto-retry,',
      '# pacing.auto-retry-recovered, pacing.auto-retry-exhausted.',
      '# max_auto_retries = 0 disables automatic retry (admission caps stay active).',
      '# Enabled with unlimited caps by default; set enabled = false to disable.',
      `enabled = ${pacing.enabled}`,
      `max_concurrent_minions = ${pacing.maxConcurrentMinions}`,
      `max_concurrent_review_turns = ${pacing.maxConcurrentReviewTurns}`,
      `backoff_base_ms = ${pacing.backoffBaseMs}`,
      `backoff_max_ms = ${pacing.backoffMaxMs}`,
      `max_auto_retries = ${pacing.maxAutoRetries}`,
    );
    for (const [providerId, override] of Object.entries(pacing.providers)) {
      lines.push(
        '',
        `[pacing.providers.${tomlString(providerId)}]`,
        '# Extra rate-limit signatures (regex bodies matched against error text',
        '# only — global text signatures, never a brand baked into code).',
        `rate_limit_patterns = [${override.rateLimitPatterns.map((pattern) => tomlString(pattern)).join(', ')}]`,
      );
    }
  } else {
    lines.push(
      '',
      '# [pacing]',
      '# Provider pacing: FIFO admission caps for minion and Perkins review',
      '# turns (queued waits are carried in the board snapshot data; live turns are never preempted),',
      '# plus bounded automatic retry for the rate-limit error class',
      '# (HTTP 429, "rate limit", "too many requests", throttling and the',
      '# rate_limit token, so Claude Code\'s statusless "high load" off-switch',
      '# is retried too). Every automatic retry is recorded as a',
      '# pacing.auto-retry ledger event. A provider policy refusal',
      '# (`cyber_policy`) is never retried or re-admitted, even when its text',
      '# reads like a rate limit.',
      '# Full ledger vocabulary: pacing.queued, pacing.admitted,',
      '# pacing.wait-cancelled, pacing.queued-rollback, pacing.auto-retry,',
      '# pacing.auto-retry-recovered, pacing.auto-retry-exhausted.',
      '# Enabled by default with unlimited admission caps. Suggested starting',
      '# point: cap minion and review turns at 3; 1s backoff, capped at 60s,',
      '# 5 retries.',
      '# max_auto_retries = 0 disables automatic retry (admission caps stay active).',
      '# Caps count MINION and Perkins review turns only: silas/bob/distiller/',
      '# chat core turns are outside this pool (the board view is not a',
      '# provider-wide count).',
      '# max_concurrent_minions = 3',
      '# max_concurrent_review_turns = 3   # 0 = unlimited',
      '# backoff_base_ms = 1000',
      '# backoff_max_ms = 60000',
      '# max_auto_retries = 5',
      '# enabled = true',
      '# Optional provider-keyed extra signatures (global text signatures), for',
      '# example:',
      '# [pacing.providers."<provider-id>"]',
      '# rate_limit_patterns = ["pacing code \\\\d+"]',
      '# [concurrency] controls resident sessions separately from these turn caps.',
    );
  }
  lines.push(
    '',
    '[logging]',
    '# service.log size-based rotation.',
    `max_bytes = ${preserved?.logging.maxBytes ?? 10_485_760}`,
    `keep = ${preserved?.logging.keep ?? 5}`,
    '',
    '[chat]',
    '# gru.frames.jsonl rotation; reconnect replay spans retained shards.',
    `frame_log_max_bytes = ${preserved?.chat.frameLogMaxBytes ?? 8_388_608}`,
    `frame_log_keep = ${preserved?.chat.frameLogKeep ?? 3}`,
    '# Gru awareness wake policy. Wakes OPEN a Gru turn so a critical alert',
    '# is acted on without the user pinging. "action-required" (default) wakes',
    '# for machine-attention rows and for a recorded owner decision Gru owns',
    '# whose follow-through is owed; "all" also for FYI/needs-owner; "never"',
    '# injects context passively before the next turn only (no autonomous',
    '# turn). Each wake is a full model turn (provider tokens + latency).',
    `notify_wake = ${tomlString(preserved?.chat.notifyWake ?? 'action-required')}`,
    '# Minimum interval between autonomous wakes; candidates inside the',
    '# window coalesce into ONE trailing wake. 0 disables the cap.',
    `wake_min_interval_ms = ${preserved?.chat.wakeMinIntervalMs ?? 300_000}`,
    '# Severity floor for a wake: "info" wakes for every routed row,',
    '# "error" only for error-severity rows.',
    `wake_min_severity = ${tomlString(preserved?.chat.wakeMinSeverity ?? 'info')}`,
    '# Local-time quiet window ("HH:MM-HH:MM", may wrap midnight); wakes',
    '# inside it defer to the window end. Empty string = off.',
    `wake_quiet_hours = ${(() => {
      const window = preserved?.chat.wakeQuietHours;
      if (window === null || window === undefined) return tomlString('');
      const hhmm = (minute: number): string =>
        `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
      return tomlString(`${hhmm(window.startMinute)}-${hhmm(window.endMinute)}`);
    })()}`,
    '# Issue #219 kill switch: an incident covered by an active decision',
    '# (issue #218) defers its wake to that decision\'s recheck instead of',
    '# opening a turn; breakers, provider walls and needs-owner rows always',
    '# wake. false restores waking for covered incidents.',
    `wake_defer_covered = ${preserved?.chat.wakeDeferCovered ?? true}`,
    '# Code-only FOR GRU mailbox recovery; startup/events/ticks use existing wake gates.',
    `mailbox_reconcile_interval_ms = ${preserved?.chat.mailboxReconcileIntervalMs ?? 300000}`,
    '# First delivered block after this much quiet time carries a "while you',
    '# were away" digest (wakes, actions, merges, staged PRs). 0 disables it.',
    `morning_digest_gap_ms = ${preserved?.chat.morningDigestGapMs ?? 28_800_000}`,
    '',
    '[worktrees]',
    '# Job/review worktree roots follow data_dir by default; uncomment only to relocate.',
  );
  const worktrees = preserved?.worktrees;
  const dataDir = preserved?.dataDir ?? values.instanceDir;
  const defaultRoot = join(dataDir, 'worktrees');
  const defaultPreserveRoot = join(dataDir, 'worktree-preserves');
  if (worktrees !== undefined && worktrees.root !== resolve(defaultRoot)) {
    lines.push(`root = ${tomlString(worktrees.root)}`);
  } else {
    lines.push(`# root = ${tomlString(defaultRoot)}`);
  }
  if (worktrees !== undefined && worktrees.preserveRoot !== resolve(defaultPreserveRoot)) {
    lines.push(`preserve_root = ${tomlString(worktrees.preserveRoot)}`);
  } else {
    lines.push(`# preserve_root = ${tomlString(defaultPreserveRoot)}`);
  }
  lines.push(
    `# Budget per one-time bootstrap setup command.`,
    `setup_timeout_ms = ${worktrees?.setupTimeoutMs ?? 120_000}`,
    '# Disk (#427, docs/WORKTREES.md): the board and GET /api/disk show what GC',
    '# uses under data_dir, by category. Over disk_budget_gb (GB of 2^30 bytes),',
    '# GC frees space losslessly: it releases the lanes of finished jobs, deletes',
    '# their review folders, then slims idle lanes. The budget never stops a',
    '# heist. 0 disables it.',
    `disk_budget_gb = ${worktrees?.diskBudgetGb ?? 30}`,
    '# With less than min_free_disk_gb free on the disk, new job and writer-child',
    '# lanes wait in a queue while GC frees space (review lanes never wait).',
    '# 0 disables the floor.',
    `min_free_disk_gb = ${worktrees?.minFreeDiskGb ?? 10}`,
    '# "automatic" (default): GC frees space on its own, and releases a finished',
    '# job\'s lane itself about ten minutes after the job ends, whether or not the',
    '# disk is over its budget (also with the budget and the floor both 0).',
    '# Cleanup goes first: the autopilot (sweep-ack) or Silas releases only a',
    '# lane cleanup has not released after 30 minutes. "proposed" opts cleanup',
    '# out: it frees nothing unasked (over the budget or under the floor it posts',
    '# one FOR YOU card listing each step and the space it frees; Accept runs',
    '# them), and the autopilot and Silas are offered a finished lane at once',
    '# (set sweep-ack = "off" under [silas.autopilot.rules] to keep the',
    '# autopilot from releasing it).',
    '# With [silas] sweep_interval_ms = 0, a lane cleanup could not release',
    '# reaches them at the next wake, which may be later than 30 minutes.',
    `reclaim_mode = ${tomlString(worktrees?.reclaimMode ?? 'automatic')}`,
    '',
    '[dispatch]',
    '# Bob consolidation knock, due-based like the dream: due at',
    '# lastBobAt + bob_interval_ms from persisted state, so a restart inherits',
    '# the cadence instead of resetting it. 0 disables it. Ships 7 days.',
    `bob_interval_ms = ${preserved?.dispatch.bobIntervalMs ?? DEFAULT_DISPATCH_CONFIG.bobIntervalMs}`,
    '# Child workers: a minion on Pi may ask GC for up to four helper',
    '# minions of its own, each tracked on the board. Only Pi can host this;',
    '# on Claude Code the setting changes nothing. false turns it off.',
    `child_workers = ${preserved?.dispatch.childWorkers ?? DEFAULT_DISPATCH_CONFIG.childWorkers}`,
    '',
    '[lessons]',
    '# Book of Lessons: deliberate journal entries → dream distillation →',
    '# concise bible chapters → progressive-disclosure pointer lines in',
    '# briefings (chapter bodies are never inlined). enabled = false disables',
    '# the dream cadence and pointer injection; the journal API stays',
    '# available because capture is deliberate and must never be lost.',
    `enabled = ${preserved?.lessons.enabled ?? true}`,
    '# Dream cadence: due lastDreamAt + interval (ms); a restart waits out',
    '# the remainder instead of resetting it. 0 = no periodic pass. Ships weekly.',
    `dream_interval_ms = ${preserved?.lessons.dreamIntervalMs ?? DEFAULT_LESSONS_CONFIG.dreamIntervalMs}`,
    `dream_on_boot = ${preserved?.lessons.dreamOnBoot ?? true}`,
    '# Hard caps (bytes): each chapter file, and the index — the only part',
    '# ever embedded in briefings. The dream trims to fit; when the index',
    '# cannot hold the chapters, the pass fails loud until they consolidate.',
    `chapter_cap_bytes = ${preserved?.lessons.chapterCapBytes ?? 4_096}`,
    `index_cap_bytes = ${preserved?.lessons.indexCapBytes ?? 1_024}`,
    '# Maximum pointer lines injected into one briefing/directive.',
    `max_references = ${preserved?.lessons.maxReferences ?? 3}`,
    '# The Break Room card: once a day, one small session on Bob\'s model',
    '# writes a sentence of plain wisdom for the day\'s lesson (and, with a',
    '# GIPHY key, the moods for its GIF). false = no call; the card shows',
    '# GC\'s own words for the lesson\'s mood.',
    `daily_card_writer = ${preserved?.lessons.dailyCardWriter ?? true}`,
    '',
    '[silas]',
    '# Hosted ops session (Silas): closes the delivered→PR→review loop and',
    '# breaks recurring blocker loops. enabled = false hosts no silas slot and',
    '# fires no wakes. There is no review-round cap: while blockers evolve the',
    '# loop continues; the directive/rebrief/escalate thresholds count',
    '# CONSECUTIVE verdict rounds carrying the SAME canonical blocker.',
    `enabled = ${preserved?.silas.enabled ?? true}`,
    `sweep_interval_ms = ${preserved?.silas.sweepIntervalMs ?? 300_000}`,
    '# Sweep wake gate (issue #217): a sweep whose digest fingerprint is',
    '# unchanged does not re-wake Silas until this much time has passed',
    '# since the last delivered wake (a bounded safety re-look). 0 = never',
    '# re-wake on an unchanged digest; a changed digest, an event whose',
    '# digest is non-empty, or a passed decision recheck always wakes (an',
    '# empty digest never wakes on its own; a due decision recheck still',
    '# does). One event is excepted: the delivery of a report-type job',
    '# (deliverable review, investigation or artifact) never wakes Silas,',
    '# because the report is for whoever commissioned it. The next sweep, or',
    '# a wake with another cause, reads the digest. The wake prompt carries',
    '# digest DELTA rows plus a pointer to GET /api/silas/digest, and the',
    '# static operating brief (orders, ops surface, skills) is injected',
    '# once per session — re-injected only when the brief hash changes,',
    '# the session handle changes, or a compaction may have dropped it).',
    `unchanged_rewake_ms = ${preserved?.silas.unchangedRewakeMs ?? 21_600_000}`,
    '# GitHub signal poll (POLL-ONLY; webhooks are not built). Once per tick',
    '# every tracked branch is read through authenticated `gh api` — merged',
    '# PR state, mergeable_state conflicts, and check-run conclusions — and',
    '# the state-change mappings apply once per observed change (merged PR',
    '# closes the lane; conflict cascades an fyi notification (mechanical',
    '# tier — Silas coordinates the conflict integration); CI failure posts',
    '# a tiered notification with the run URL; CI green',
    '# records the review-gate signal event). 0 disables the poll; requires',
    '# an authenticated `gh` (see README Prerequisites). Rate-limit headroom:',
    '# calls are capped per tick — at most 3000 of the authenticated 5000/h.',
    '# The same interval also drives the GitLab merge-request poll: one read',
    '# per tracked merge request per tick via `GITLAB_TOKEN` (or `GL_TOKEN`),',
    '# bounded by wall clock (30 s per tick), never by a call count. 0',
    '# disables both polls; without either token each GitLab lane records a',
    '# token-missing read failure and its FOR YOU row stays withheld.',
    `poll_interval_ms = ${preserved?.silas.pollIntervalMs ?? 60_000}`,
    `stall_threshold_ms = ${preserved?.silas.stallThresholdMs ?? 1_800_000}`,
    `directive_at = ${preserved?.silas.directiveAt ?? 2}`,
    `rebrief_at = ${preserved?.silas.rebriefAt ?? 3}`,
    `escalate_at = ${preserved?.silas.escalateAt ?? 4}`,
    '',
    '[silas.autopilot]',
    '# Routine ops steps run in code before Silas is woken, so they cost no model turn',
    '# (issue #243): arming and re-arming reviews, fix directives and re-briefs,',
    '# PR conflict integration, registering a delivered PR, and releasing a finished',
    '# lane (at most three a pass). It is on by default.',
    '# `enabled = false` turns all of it off.',
    '# A rule can be set to "off" or "dry-run" under [silas.autopilot.rules].',
    '# A step that did not finish is not repeated on every pass: a paused release',
    '# waits for its FOR YOU card; a call that failed, a deferred review and a',
    '# failed directive wait for news from the job, or an hour.',
    '# A file generated before this was the default is switched over once, at a',
    '# service start, if it still says `enabled = false` and',
    '# `default_mode = "dry-run"` and sets no rule of its own below (the generated',
    '# verification-repair line does not count while it says "off").',
    `enabled = ${preserved?.silas.autopilot.enabled ?? true}`,
    '# Issue #443: the mode of every rule without its own entry below, including',
    '# rules added by later releases. One rule is the exception: verification-repair',
    '# stays off, whatever this says, until its own entry turns it on.',
    `default_mode = ${tomlString(preserved?.silas.autopilot.defaultMode ?? 'enforce')}`,
    '',
    '[silas.autopilot.rules]',
    '# Per-rule mode: "off" (records nothing, calls nothing), "dry-run" (records',
    '# the call it would make) or "enforce" (makes it). A rule listed here',
    '# overrides `default_mode`; `enabled = false` still turns it off.',
    '# Rules: clean-abort-service-restart, verdict-rung-directive,',
    '# verdict-rung-rebrief, verification-repair, pr-conflict-rebase, sweep-ack,',
    '# delivered-pr-register, pr-review-trigger.',
    '# verification-repair is off unless you turn it on: it sends a repair directive',
    '# for every failed verification run, including runs that fail on purpose, so',
    '# it stays off until it can tell them apart.',
    ...Object.entries<SilasAutopilotRuleMode>({
      ...(SILAS_AUTOPILOT_BUILT_IN_MODES as Record<string, SilasAutopilotRuleMode>),
      ...preserved?.silas.autopilot.rules,
    })
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([ruleId, mode]) => `${ruleId} = ${tomlString(mode)}`),
    '',
    '[provider_recovery]',
    '# Provider-recovery sensor (owner-approved 2026-09-28): watches EXPLICIT',
    '# temporary provider waits on supported routes (v1: the zai-coding-cn',
    '# GLM coding route), probes each exact provider/model/credential binding',
    '# on a shared bounded cadence (a tiny no-history/no-tools generation,',
    '# ≤64 output tokens, no hidden retries), and on completed producer',
    '# evidence wakes Silas once to claim guarded continuations — no owner',
    '# ACK for eligible waits. The openai-codex route and claude-code lanes',
    '# on the native claude.ai login are checked by read-only usage-metadata',
    '# reads instead (no generation). GLM/Codex are DISABLED BY DEFAULT: owner',
    '# activation is manual. Auth/billing/ambiguous failures and unsupported',
    '# providers stay machine attention: Gru decides the direction and asks the',
    '# owner only through a typed reserved decision.',
    `enabled = ${preserved?.providerRecovery?.enabled ?? false}`,
    '# claude-code lanes on the native claude.ai login: a usage-limit wall',
    '# waits on the claude.ai usage endpoint and resumes when the window',
    '# resets. ON by default, independent of `enabled`. Off — and always for',
    '# API-key/override contexts — Claude quota walls are left to Gru. Turning',
    '# either switch off hands that provider\'s open waits to Gru at the next',
    '# boot (an action-required notice per wait; none where the owner already',
    '# holds the lane\'s stop) — never stranded.',
    `claude_native = ${preserved?.providerRecovery?.claudeNative ?? true}`,
    '# Sensor tick (how often routes are re-examined). The check cadence',
    '# itself cannot go below the approved 300 s floor.',
    `tick_interval_ms = ${preserved?.providerRecovery?.tickIntervalMs ?? 30_000}`,
    `cadence_min_ms = ${preserved?.providerRecovery?.cadenceMinMs ?? 300_000}`,
    '# Rolling probe budget per route (approval cap: 12/hour; config may',
    '# only lower it). Trustworthy provider Retry-After hints reschedule',
    '# within [cadence_min_ms, retry_after_max_ms].',
    `max_attempts_per_hour = ${preserved?.providerRecovery?.maxAttemptsPerHour ?? 12}`,
    `probe_backoff_base_ms = ${preserved?.providerRecovery?.probeBackoffBaseMs ?? 60_000}`,
    `probe_backoff_max_ms = ${preserved?.providerRecovery?.probeBackoffMaxMs ?? 1_800_000}`,
    '# Bounded false-recovery ladder: after this many recovered-',
    '# then-re-hit continuations the route escalates to Gru (action-',
    '# required) and probing suspends for suspension_ms.',
    `false_recovery_escalate_at = ${preserved?.providerRecovery?.falseRecoveryEscalateAt ?? 3}`,
    `suspension_ms = ${preserved?.providerRecovery?.suspensionMs ?? 21_600_000}`,
    `retry_after_max_ms = ${preserved?.providerRecovery?.retryAfterMaxMs ?? 3_600_000}`,
    '# Finite timeout for one probe I/O (generation or metadata read); also',
    '# bounds the durable pre-I/O reservation expiry.',
    `probe_timeout_ms = ${preserved?.providerRecovery?.probeTimeoutMs ?? 30_000}`,
    '# GLM bounded generation fallback (<=64 output tokens, no history/tools,',
    '# no hidden retries). The owner overlay keeps it DISABLED in production:',
    '# false means GLM checks fail closed (no readiness endpoint exists yet).',
    `glm_generation_fallback = ${preserved?.providerRecovery?.glmGenerationFallback ?? false}`,
    '',
    '[vector]',
    '# Vector\'s raids (#351, docs/VECTOR.md): Gru-directed adversarial property',
    '# campaigns against code already on the default branch, off the heist path.',
    '# Raids gate nothing: no merge, review or verification waits on one, and a',
    '# raid that finds nothing is never a pass. Raids spend quota, so they are',
    '# off until you opt in: true lets Gru plan raids; false = no candidate list,',
    '# no Gru turn, no Vector session, and a chat raid request is refused.',
    '# A repository opts out with `[vector] enabled = false` in its own',
    '# .gru-command/worktree.toml.',
    `enabled = ${preserved?.vector?.enabled ?? false}`,
    '# "proposed": each raid Gru picks waits for your Accept in FOR YOU.',
    '# "autonomous": Gru launches raids without asking (board activity only).',
    `raid_mode = ${tomlString(preserved?.vector?.raidMode ?? 'proposed')}`,
    '# "proposed": each break-in waits for your Accept in FOR YOU before Gru',
    '# dispatches its fix heist. "autonomous": Gru dispatches it without asking.',
    `fix_mode = ${tomlString(preserved?.vector?.fixMode ?? 'proposed')}`,
    '# How often code rebuilds the raid candidate list (ms); only a changed list',
    '# costs a Gru turn. 0 = raids only when you ask Gru in chat.',
    `plan_interval_ms = ${preserved?.vector?.planIntervalMs ?? 86_400_000}`,
    '# Per-raid budgets, never raised after failures or an empty raid. Each',
    '# attack runs a known-bad and a healthy control before it runs against the',
    '# target, plus a baseline and a fresh replay when it fails, so one round',
    '# costs three to five sandboxed runs. A round starts only while five runs',
    '# are left, so max_runs is at least 5.',
    `max_rounds = ${preserved?.vector?.maxRounds ?? 4}`,
    `max_runs = ${preserved?.vector?.maxRuns ?? 16}`,
    `max_raid_ms = ${preserved?.vector?.maxRaidMs ?? 1_800_000}`,
    '# Token cap where the runtime reports usage; when it does not, the round,',
    '# run and time caps still bind and the raid report says so.',
    `max_raid_tokens = ${preserved?.vector?.maxRaidTokens ?? 400_000}`,
    '# Raids per repository in any rolling 24 hours: started, waiting to run,',
    '# or ended before starting (refused, or failed before they started).',
    `max_raids_per_day = ${preserved?.vector?.maxRaidsPerDay ?? 2}`,
    '',
    '[pr_media]',
    '# Screenshots and clips in PRs (docs/PR-MEDIA.md): minions submit captures',
    '# of their committed head, GC binds each one to that exact commit, shows',
    '# them on the FOR YOU ready-PR card and writes them into the PR/MR',
    '# description. A capture of an older head is shown as superseded, never',
    '# as current. Captures use mock or seed data only.',
    '# false = the capture API refuses and nothing is shown or published.',
    `enabled = ${preserved?.prMedia?.enabled ?? true}`,
    '# "autonomous": GC writes the description\'s media section itself (on a',
    '# public repository the media is public). "never": FOR YOU only.',
    `publish = ${tomlString(preserved?.prMedia?.publish ?? 'autonomous')}`,
    '',
    '[onboarding]',
    '# Onboarding heists (#427, docs/ONBOARDING.md): a managed repository whose',
    '# origin default branch has no .gru-command/worktree.toml gets no lane',
    '# setup and no verify command. GC finds those repositories at start (only',
    '# when origin answers; an unreachable origin is never taken as missing) and',
    '# a minion opens a PR adding the manifest, derived from the repository\'s',
    '# own CI, build files and README.',
    '# "proposed": one FOR YOU card per repository; Accept dispatches the heist,',
    '# Decline is remembered until you ask Gru to propose it again.',
    '# "autonomous": GC dispatches the heist and posts a board FYI row.',
    '# "off": nothing is checked, proposed or dispatched, and the installer\'s',
    '# consent is not read. An open onboarding heist is still proven before',
    '# review in every mode.',
    `mode = ${tomlString(preserved?.onboarding?.mode ?? 'proposed')}`,
    '',
    '[roll]',
    '# Graceful self-roll drain policy: how long the service waits for',
    '# in-flight review rounds and mid-turn agent sessions to settle before it',
    '# swaps the build and lets the OS service manager relaunch the unit.',
    '# 0 = snapshot the in-flight work and swap now (recovery marks',
    '# interrupted rounds INCOMPLETE and resumes sessions).',
    `drain_timeout_ms = ${preserved?.roll.drainTimeoutMs ?? 900_000}`,
    '# Restart the service by itself when its background file and network',
    '# work stops answering (the board still opens, but nothing starts or',
    '# finishes, and only a restart clears it). It waits about 15 minutes to',
    '# be sure, restarts at most once an hour, and leaves a note on the board.',
    '# false = never restart by itself; a FOR YOU notice asks you to instead.',
    `restart_on_freeze = ${preserved?.roll.restartOnFreeze ?? true}`,
    '',
    '[ledger]',
    '# Before an update migrates the ledger, GC copies it beside itself',
    '# (ledger/ledger.db.before-migration-<from>-to-<to>-<time>), because the',
    '# previous build refuses a migrated ledger; the copy is how you go back',
    '# (docs/LEDGER.md). It keeps the copies for the last two completed updates.',
    '# A copy that cannot be made (no space, no permission) stops the start',
    '# and migrates nothing. false migrates without a copy.',
    `copy_before_migration = ${String(preserved?.ledger?.copyBeforeMigration ?? true)}`,
    '',
    '[concurrency]',
    '# Service-wide resident worker sessions (including idle minions, review',
    '# leads and lens children). Gru, Silas and Bob do not use this pool.',
    '# With Perkins reviews enabled (the default), at least 2 are required so',
    '# a review lead and one child can be admitted together; at capacity new',
    '# work queues FIFO and only genuinely idle workers are reclaimed',
    '# (sessions, lanes and untracked work are preserved for resume).',
    '# Positive integer <= 128 (documented sanity ceiling).',
    `max_workers = ${preserved?.concurrency.maxWorkers ?? 4}`,
    '',
    '[review]',
    '# Review gate policy. true keeps Perkins as the primary gate behind the',
    '# fail-closed four-leg pre-flight (bundled resource integrity, review-model',
    '# provider auth, code-host token for the round probe, review policy',
    '# enabled); a failed leg is always reported, never a silent downgrade.',
    '# github.com verdicts publish as the installed Perkins GitHub App',
    '# (perkins-review[bot]); with enabled = true and no bundle the setup',
    '# wizard and every boot name the gap — verdict publication identity:',
    '# MISSING (self-author 422) (see docs/PERKINS-APP-PUBLICATION.md).',
    '# false routes every review request to the installed bmad-review fallback',
    '# gate (findings triaged; blockers routed to the implementing minion as fix',
    '# directives; 0 blockers clear review/fix routing only — a fallback PASS is not a Perkins READY; merge stays user-held).',
    `enabled = ${preserved?.review.enabled ?? true}`,
    '# Simultaneous lens children inside the global resident pool (not extra slots).',
    '# Positive integer <= 32 (review-gated bound); effective concurrency also',
    '# depends on spare global slots. Specialists are lead-selected whole-change',
    '# lenses run in explicit batches inside ONE round; the round stays bounded',
    '# to 16 real runs and two attempts per lens regardless of this ceiling.',
    `max_concurrent_children = ${preserved?.review.maxConcurrentChildren ?? 2}`,
    '',
    ...mergeSection(preserved),
    '',
    '[verify]',
    '# Verification scheduler: lanes request their project\'s verify command',
    '# through POST /api/verify; the scheduler owns ONE global test budget',
    '# across lanes/repos. It governs only verification commands submitted',
    '# through that API — it does not set AI-agent/reviewer counts and does',
    '# not govern arbitrary commands run directly outside it. Requests',
    '# beyond max_concurrent queue FIFO (except a long scope whose own cap',
    '# is full) and wait at least lock_wait_timeout_ms, longer when the',
    '# runs ahead of them can still be running; only a request that',
    '# outlasts both fails loud. A holder whose pid is dead is released,',
    '# and every run is recorded for review evidence.',
    '# Maximum simultaneous verification commands; 1 serializes runs and',
    '# later requests queue FIFO (a long_scopes class below caps under it).',
    '# Not a per-command test-worker count.',
    `max_concurrent = ${preserved?.verify.maxConcurrent ?? 1}`,
    '# Scope names whose runs are LONG before any run has shown it, e.g.',
    '# ["full", "typecheck"]: names from a repo\'s .gru-command/worktree.toml',
    '# [verify] table (lowercase identifiers). You usually need none: a scope',
    '# whose recent runs took five minutes or more is treated as long',
    '# automatically (any of its last three counted runs in that repository,',
    '# or one the run timeout cut; a quick failure is not counted). Use this',
    '# to name one in advance.',
    '# Whenever two or more runs may run at once (the effective concurrency, see',
    '# worker_budget, is at least 2), ONE slot is kept for runs of every other',
    '# scope, the short ones, while one of them is queued: a queued short scope is',
    '# admitted ahead of a waiting long one. With no short scope queued the',
    '# kept slot is lent to a long scope instead of sitting idle, so a short',
    '# scope that arrives later waits for the next slot to free. A name no',
    '# repo declares simply never matches. Empty = []; at an',
    '# effective concurrency of 1 nothing is reserved (the one slot cannot be',
    '# withheld from a whole class without starving it), so the setting is',
    '# inert there.',
    `long_scopes = [${(preserved?.verify.longScopes ?? []).map(tomlString).join(', ')}]`,
    '# Total test-runner worker allowance across admitted runs, NOT AI',
    '# agents/reviewers. 0 = auto: max(1, OS-available CPU parallelism - 2).',
    '# The allowance is split across the effective concurrency (max_concurrent',
    '# clamped so the budget is never exceeded; each run gets its share,',
    '# minimum 1). Enforcement passes supported runner worker settings to',
    '# each run (vitest pool env vars + GRU_VERIFY_*); it is not an OS CPU',
    '# quota and reserves no cores.',
    `worker_budget = ${preserved?.verify.workerBudget ?? 0}`,
    '# Minimum wait for a queued request before it may give up, in',
    '# milliseconds; 900000 = 15 minutes. The wait is the LATER of this floor',
    '# and the bounds of the runs ahead of it (run_timeout_ms + kill grace),',
    '# so a request is never failed while the work it waits for could still',
    '# end. Expiry fails that queued request loud without',
    '# starting it; the current holder is not terminated.',
    `lock_wait_timeout_ms = ${preserved?.verify.lockWaitTimeoutMs ?? 900_000}`,
    '# Execution deadline after a run starts (queue wait excluded), in',
    '# milliseconds; 1800000 = 30 minutes. On expiry the scheduler SIGTERMs',
    '# the run\'s process group, then SIGKILLs after the 5-second grace if',
    '# needed, and records the run as timed out / non-success.',
    `run_timeout_ms = ${preserved?.verify.runTimeoutMs ?? 1_800_000}`,
    '',
    ...briefingReviewSection(preserved),
    '',
    decisionsConfigFor(preserved?.decisions ?? null),
  );
  return `${lines.join('\n')}\n`;
}

/** `[merge]` (#702): commented out unless the owner's own config sets it, so
 * a generated file is no decision: the owner is asked on FOR YOU and GC
 * waits a day before its first automatic merge. A re-run keeps every line
 * the owner wrote (the `[env]`/`[pacing]` idiom). */
function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/u.test(name) ? name : tomlString(name);
}

function mergeSection(preserved: GruCommandConfig | null | undefined): string[] {
  const merge = preserved?.merge;
  const repos = Object.entries(merge?.repos ?? {});
  const wait = Object.entries(merge?.wait ?? {});
  const active = merge !== undefined && (merge.autoExplicit || repos.length > 0 || wait.length > 0);
  return [
    active ? '[merge]' : '# [merge]',
    '# Low-risk pull requests GC merges by itself (docs/CONFIG.md, "Automatic',
    '# merging"): only documentation, tests or wording (text people read in strings,',
    '# confirmed by Perkins), on the exact head',
    '# Perkins passed and CI finished green, with GitHub\'s own merge rules',
    '# met. Everything else waits for you. "low-risk" (the default) or "off".',
    '# Writing this line yourself is your answer: no FOR YOU card, no first-day',
    '# wait. GitLab merge requests always wait for you.',
    merge?.autoExplicit === true ? `auto = ${tomlString(merge.auto)}` : '# auto = "low-risk"',
    '',
    active && repos.length > 0 ? '[merge.repos]' : '# [merge.repos]',
    '# One repository\'s own setting, by its name in managed_repos: "low-risk",',
    '# "off" or "reviewed".',
    '# "reviewed" is off unless you write it (docs/CONFIG.md, "Merging code',
    '# Perkins passed"): Code that Perkins passed reaches your main branch',
    '# without you reading it first. Where that main branch goes live by itself,',
    '# these merges go live too. GC merges only when Perkins passed the exact',
    '# head and every check and the main branch are green. Only code, pages,',
    '# translations, documents and pictures merge: settings and data files, CI,',
    '# agent instructions, dependencies, deploys and migrations still wait for',
    '# you, and each merge has Undo on the board.',
    ...(repos.length > 0
      ? repos.map(([name, mode]) => `${tomlKey(name)} = ${tomlString(mode)}`)
      : ['# For example, with repositories of these names:', '# my-site = "off"', '# my-app = "reviewed"']),
    '',
    active && wait.length > 0 ? '[merge.wait]' : '# [merge.wait]',
    '# Paths of one repository that always wait for you, whatever its setting,',
    '# read like .gitignore lines: "payments" is a folder of that name at any',
    '# depth and all under it, "*.sql" any such file, a leading "/" ties a path',
    '# to the top of the repository. Letter case does not matter.',
    ...(wait.length > 0
      ? wait.map(([name, globs]) => `${tomlKey(name)} = [${globs.map(tomlString).join(', ')}]`)
      : ['# For example, with a repository of this name:', '# my-app = ["payments", "*.sql"]']),
  ];
}

/** `[briefing_review]` (GH-505): Nefario, the pre-dispatch briefing review.
 * Emitted ACTIVE when a previously loaded config is being re-emitted (the
 * `[env]`/`[pacing]` idiom: a re-run never silently drops or reverts user
 * configuration), and as a commented example otherwise — a default config
 * must stay parseable by a pre-Nefario build after `gru roll`, so roll that
 * build back only from a config without the block. */
function briefingReviewSection(preserved: GruCommandConfig | null | undefined): string[] {
  const active = preserved !== null && preserved !== undefined;
  const enabled = preserved?.briefingReview.enabled ?? true;
  const stage = preserved?.briefingReview.stage ?? 'auto';
  const stageLiteral = typeof stage === 'string' ? `"${stage}"` : String(stage);
  return [
    active ? '[briefing_review]' : '# [briefing_review]',
    '# Nefario (docs/BRIEFING-REVIEW.md): Gru commissions a zero-context review',
    '# of one briefing BEFORE POST /api/dispatch; tier picks the lenses (low =',
    '# stranger, medium = +acceptance/verification, high = all five). The review',
    '# is binding on readiness (it can hold a dispatch back) and advisory on',
    '# content (it never changes scope or overrides an owner ruling).',
    '# enabled = false is the stop state: no commission (503), no readiness',
    '# refusal, and a zeroed board card. Leave it out of a config an older',
    '# build must still parse.',
    active ? `enabled = ${String(enabled)}` : '# enabled = true',
    '# stage = "auto" follows the tier: high and medium are enforced, low is',
    '# advisory. stage = 1 records provenance and refuses only a FALSE claim;',
    '# stage = 2 also refuses a high-tier dispatch; stage = 3 forces high + medium.',
    active ? `stage = ${stageLiteral}` : '# stage = "auto"',
  ];
}

/** `[game_dev]` and its nested `[game_dev.profiles.<name>]` tables: explicit
 * game repositories plus task-profile bindings, commented out unless the
 * owner's config lists any of them. Active lens_profiles and overridden or
 * added profiles are re-emitted ACTIVE so a regeneration never loses them. */
function gameDevSection(preserved: GruCommandConfig | null | undefined): string[] {
  const repos = preserved?.gameDev.repos ?? [];
  const lensProfiles = Object.entries(preserved?.gameDev.lensProfiles ?? {})
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  // Every profile the owner set, even one written with a built-in's values:
  // a set profile wins over a built-in that follows its role on pi.
  const configured = new Set(preserved?.gameDev.configuredProfiles ?? []);
  const overrides = Object.entries(preserved?.profiles ?? {}).filter(([name]) => configured.has(name));
  const active = repos.length > 0 || lensProfiles.length > 0 || overrides.length > 0;
  const lines = [
    active ? '[game_dev]' : '# [game_dev]',
    '# Game-development repositories, by managed_repos name. Empty (the default) means every repository is software.',
    '# Game mode adds the game build playbook, game planning template, task profiles, the game test checklist',
    '# and the game review lenses. It is never inferred from files or models. Optional per-lens review models',
    '# are named in a lens_profiles table mapping a game lens id (frames, sound, ...) to a task profile name.',
    ...(active
      ? [`repos = [${repos.map(tomlString).join(', ')}]`]
      : ['# For example, with a managed repository named my-game:', '# repos = ["my-game"]']),
  ];
  if (lensProfiles.length > 0) {
    lines.push('', '[game_dev.lens_profiles]', ...lensProfiles.map(([lens, profile]) => `${lens} = ${tomlString(profile)}`));
  }
  lines.push(
    '',
    '# Task profiles for game-dev work only: runtime "claude-code" or "pi"; model is a runtime reference',
    '# ("default" inherits the runtime/role default). For pi, model must name a provider/model your Pi setup',
    '# serves (for example "my-provider/my-model"); claude-code takes a CLI model name. thinking_level is',
    '# optional. A [game_dev.profiles.<name>] table replaces the built-in profile of that name or adds a new one.',
    '# Built-ins: designer (claude-code/fable), engineer (claude-code/opus), reviewer',
    '# (claude-code/opus, the default game review lens model), quick (claude-code/sonnet).',
    '# A built-in applies only where its role (minion for designer, engineer and quick; perkins for reviewer)',
    '# runs on claude-code; where that role runs on pi, a built-in you have not set here uses that role\'s',
    '# runtime, model and thinking.',
    '# Decision provider profiles are unrelated: decisions.providers.<name> and decisions.surfaces (see below).',
  );
  if (overrides.length > 0) {
    for (const [name, profile] of overrides) {
      lines.push(
        `[game_dev.profiles.${name}]`,
        `runtime = ${tomlString(profile.runtime)}`,
        `model = ${tomlString(profile.model)}`,
        ...(profile.thinkingLevel === undefined ? [] : [`thinking_level = ${tomlString(profile.thinkingLevel)}`]),
      );
    }
  } else {
    lines.push(
      '# For example, these are the built-in designer values (an explicit thinking_level of "default"',
      '# is the same as leaving it out); uncomment to pin them or edit them:',
      '# [game_dev.profiles.designer]',
      '# runtime = "claude-code"',
      '# model = "fable"',
      '# thinking_level = "default"',
    );
  }
  return lines;
}

/** Values used for the generated docs/CONFIG.md reference block. */
const DOC_EXAMPLE_VALUES: CompleteConfigValues = {
  instanceDir: '~/.gru-command',
  workspaceRoot: '~/code',
  managedRepos: ['project-a', 'project-c'],
  host: '127.0.0.1',
  port: 7665,
  token: 'a-random-pairing-token',
  runtime: 'claude-code',
  model: MODEL_DEFAULT_SENTINEL,
  thinkingLevel: MODEL_DEFAULT_SENTINEL,
  roles: {},
};

const DOC_BLOCK_BEGIN =
  '<!-- BEGIN GENERATED CONFIG REFERENCE — source: src/config-reference.ts; regenerate: npm run config:docs -->';
const DOC_BLOCK_END = '<!-- END GENERATED CONFIG REFERENCE -->';

/** The managed, generated reference block for docs/CONFIG.md. */
export function renderConfigDocBlock(): string {
  return `${DOC_BLOCK_BEGIN}\n\`\`\`toml\n${renderReferenceConfig(DOC_EXAMPLE_VALUES)}\`\`\`\n${DOC_BLOCK_END}`;
}
