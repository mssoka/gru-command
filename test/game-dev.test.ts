import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_TASK_PROFILES,
  configPathFor,
  loadConfig,
  resolveSpawnPolicy,
  type GruCommandConfig,
  type RuntimeId,
} from '../src/config.js';
import {
  GAME_DEV_RUNTIME_MISSING_KIND, JOB_TASK_PROFILE_EVENT, gameRepoLookup, TaskProfileError, heistProfileChoices, isGameRepo, persistedTaskProfile, reportGameDevRuntimes,
  nameableTaskProfiles, profileFromBriefing, repoModeOf, resolveTaskProfile, restartTaskProfileSpawnOptions, taskProfileEventPayload, taskProfileSpawnOptions,
  REVIEWER_PROFILE, TaskProfileMissingError,
} from '../src/game-dev.js';
import { DEFAULT_BUILD_HEIST_PROFILE } from '../src/plans/profile-names.js';
import { parseBlueprintDocument, type BlueprintDocument } from '../src/plans/blueprint-doc.js';
import { pantryPalAgreedDocument } from '../web/mock/plan-examples.js';
import { buildPlannerPrompt, createPlanner, type PlannerPromptInput } from '../src/plans/planner.js';
import { createWorkflowSessionBinder } from '../src/workflows/session.js';
import { makeWorkflowLane } from './helpers/workflow-lane.js';
import { managedSkillsPromptNote } from '../src/runtime/managed-skills.js';
import { loadBundledWorkflowRuntime } from '../src/workflows/runtime.js';
import { REQUIRED_GAME_DESIGNER_WORKFLOW_FILE, REQUIRED_GAME_DEV_WORKFLOW_FILE, REQUIRED_GAME_PLAN_WORKFLOW_FILE } from '../src/workflows/manifest.js';
import { DispatchService } from '../src/dispatch/service.js';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { fakeHandle } from './helpers/creation-continuation.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { AgentHandle, AgentRuntime, PromptOptions, PromptTurnVerdict, RuntimeEvent, SpawnOptions } from '../src/runtime/types.js';
import type { Role } from '../src/config.js';
import { SessionStore } from '../src/sessions/store.js';
import { EventBus } from '../src/events/bus.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { renderReferenceConfig } from '../src/config-reference.js';
import { BoardEngine } from '../src/board/engine.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { NO_REVIEW_OWNER_LEDGER } from './helpers/no-review-owner-ledger.js';
import { handoffFixture, entriesByHeist, writeVersion, type HandoffFixture } from './helpers/plans-handoff-fixture.js';
import { canonical, digest } from '../src/intake/types.js';
import { routeFixDirectiveToMinion } from '../src/dispatch/fix-directive.js';
import { BLUEPRINT_FILE_HEIST } from '../src/plans/build-status-types.js';
import { spyOnSql } from './helpers/sql-spy.js';
import { validatePlan } from '../src/intake/planner.js';
import { planBuildCapture, planBuildIntakePlan, planEntryIdentity } from '../src/plans/build-slice.js';

const runs: (() => void)[] = [];
afterEach(() => {
  while (runs.length > 0) runs.pop()!();
});

function tempDir(prefix = 'gc-game-dev-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  runs.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function configWith(toml: string): GruCommandConfig {
  const home = tempDir();
  return loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester', toml);
}

function gameBuildDocument(profile: 'designer' | 'engineer' | 'quick' = 'engineer'): BlueprintDocument {
  const doc = pantryPalAgreedDocument() as unknown as BlueprintDocument;
  return {
    ...doc,
    build: {
      heists: doc.build!.heists.map((heist) => ({ ...heist, profile })),
    },
  };
}

const caps = {
  streaming: false, steer: 'queued' as const, resume: 'file' as const, images: false,
  thinking: false, thinkingLevelControl: true, followUp: false,
};

function fakeRuntimeAdapter(id: RuntimeId, seen: SpawnOptions[], options: { readonly fail?: Error } = {}): AgentRuntime {
  return {
    id,
    capabilities: caps,
    health: () => ({ state: 'ok' }),
    dispose: async () => {},
    spawn: async (role: Role, opts: SpawnOptions = {}): Promise<AgentHandle> => {
      seen.push(opts);
      if (options.fail !== undefined) throw options.fail;
      return {
        id: opts.agentId ?? `${id}-worker`,
        role,
        sessionFile: opts.resumeFile ?? join(tempDir(), 'worker.jsonl'),
        capabilities: caps,
        health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
        cessationEvidence: () => 'ceased',
        subscribe: () => () => {},
        prompt: async () => {},
        steer: async () => {},
        followUp: async () => {},
        dispose: async () => {},
      };
    },
  };
}

function tempLedger(): { readonly ledger: LedgerApi; readonly dir: string } {
  const dir = tempDir();
  const db = new LedgerDb(dir);
  runs.push(() => db.close());
  return { ledger: new LedgerApi(db.handle), dir };
}

describe('game-dev mode configuration', () => {
  it('defaults to no game repositories and the built-in task profiles, and looks a mode up without inference', () => {
    const config = configWith('');
    expect(config.gameDev).toEqual({ repos: [] });
    expect(config.profiles).toEqual(BUILTIN_TASK_PROFILES);
    expect(config.profiles).toMatchObject({
      designer: { runtime: 'claude-code', model: 'fable' },
      engineer: { runtime: 'claude-code', model: 'opus' },
      reviewer: { runtime: 'claude-code', model: 'opus' },
      quick: { runtime: 'claude-code', model: 'sonnet' },
    });
    expect(repoModeOf(config, 'anything')).toBe('software');
    expect(isGameRepo(config, null)).toBe(false);
  });

  it('parses explicit game repositories, rejects unknown or duplicate names, and returns game only for them', () => {
    const config = configWith(`
managed_repos = ["game-fixture", "sample-game"]
[game_dev]
repos = ["game-fixture"]
`);
    expect(config.gameDev.repos).toEqual(['game-fixture']);
    expect(repoModeOf(config, 'game-fixture')).toBe('game');
    expect(repoModeOf(config, 'sample-game')).toBe('software');
    // The lookup is cached on the loaded config and remains repeatable.
    expect(isGameRepo(config, 'game-fixture')).toBe(true);

    expect(() => configWith('managed_repos = ["game-fixture"]\n[game_dev]\nrepos = ["missing"]\n'))
      .toThrow(/game_dev\.repos names "missing", which is not in managed_repos/u);
    expect(() => configWith('managed_repos = ["game-fixture"]\n[game_dev]\nrepos = ["game-fixture", "game-fixture"]\n'))
      .toThrow(/game_dev\.repos must not contain duplicate repository names/u);
    expect(() => configWith('[game_dev]\nrepos = "game-fixture"\n'))
      .toThrow(/game_dev\.repos must be a list/u);
    expect(() => configWith('[game_dev]\nmode = "game"\n'))
      .toThrow(/unknown key `mode` in \[game_dev\]/u);
  });

  it('parses profile overrides and custom profiles, with load-time validation', () => {
    const config = configWith(`
managed_repos = ["game-fixture"]
[game_dev]
repos = ["game-fixture"]
lens_profiles = { frames = "artist" }
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
thinking_level = "high"
[game_dev.profiles.artist]
runtime = "pi"
model = "default"
`);
    expect(config.profiles.designer).toEqual({ runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' });
    expect(config.profiles.artist).toEqual({ runtime: 'pi', model: 'default' });
    expect(config.profiles.engineer).toEqual(BUILTIN_TASK_PROFILES.engineer);
    expect(config.gameDev.lensProfiles).toEqual({ frames: 'artist' });

    expect(() => configWith('[game_dev.profiles.designer]\nruntime = "other"\nmodel = "x"\n'))
      .toThrow(/unknown runtime `other`/u);
    expect(() => configWith('[game_dev.profiles.designer]\nruntime = "pi"\n'))
      .toThrow(/game_dev\.profiles\.designer\.model is required/u);
    expect(() => configWith('[game_dev.profiles.designer]\nmodel = "fable"\n'))
      .toThrow(/game_dev\.profiles\.designer\.runtime is required/u);
    expect(() => configWith('[game_dev.profiles.designer]\nruntime = "pi"\nmodel = "no-provider"\n'))
      .toThrow(/game_dev\.profiles\.designer\.model must be "provider\/model" or "default" for pi/u);
    expect(() => configWith('[game_dev.profiles.designer]\nruntime = "claude-code"\nmodel = "fable"\nthinking_level = "minimal"\n'))
      .toThrow(/game_dev\.profiles\.designer\.thinking_level must be "default" or one of/u);
    expect(() => configWith('[game_dev.profiles.designer]\nruntime = "claude-code"\nmodel = "fable"\nbanana = "x"\n'))
      .toThrow(/unknown key `banana` in \[game_dev\.profiles\.designer\]/u);
    expect(() => configWith('[game_dev.profiles."Bad Name"]\nruntime = "pi"\nmodel = "default"\n'))
      .toThrow(/profile name/u);
    // The old top-level table is refused loud and points at the nested one.
    expect(() => configWith('[profiles.designer]\nruntime = "pi"\nmodel = "astern/astra"\n'))
      .toThrow(/\[game_dev\.profiles\.designer\]/u);
  });
});

describe('task profile resolution', () => {
  it('resolves built-ins, owner overrides, and "default" inheriting runtime/role config', () => {
    // The builders run on claude-code here, so the unset built-ins apply.
    const config = configWith(`
managed_repos = ["game-fixture"]
[runtimes]
default = "claude-code"
[game_dev]
repos = ["game-fixture"]
[models]
default = "default-model"
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
thinking_level = "high"
[game_dev.profiles.quick]
runtime = "claude-code"
model = "default"
thinking_level = "low"
`);
    expect(resolveTaskProfile(config, 'designer', 'minion')).toEqual({
      profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high',
    });
    expect(resolveTaskProfile(config, 'engineer', 'minion')).toEqual({
      profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default',
    });
    // A profile model of "default" inherits the runtime/role policy instead of pinning a model.
    expect(resolveTaskProfile(config, 'quick', 'minion')).toEqual({
      profile: 'quick', runtime: 'claude-code', model: 'default-model', thinkingLevel: 'low',
    });
    expect(heistProfileChoices(config).map((choice) => choice.profile)).toEqual(['designer', 'engineer', 'quick']);
    expect(() => resolveTaskProfile(config, 'nope')).toThrow(TaskProfileError);
    expect(() => resolveTaskProfile(config, 'nope')).toThrow(/unknown task profile "nope".*configured profiles/u);
    // Object.prototype keys are not configured profiles, and malformed
    // profile objects fail loud instead of silently falling back.
    for (const prototypeKey of ['constructor', 'toString', '__proto__']) {
      expect(() => resolveTaskProfile(config, prototypeKey)).toThrow(TaskProfileError);
      expect(() => resolveTaskProfile(config, prototypeKey)).toThrow(/unknown task profile/u);
    }
    expect(() => resolveTaskProfile({ ...config, profiles: { ...config.profiles, broken: { runtime: 'other', model: 'x' } } } as unknown as GruCommandConfig, 'broken'))
      .toThrow(/task profile "broken" is malformed/u);
  });

  it('extracts a profile from a plan briefing only, and persists/reuses the resolved assignment', () => {
    expect(profileFromBriefing(JSON.stringify({ heist: { profile: 'designer' } }))).toBe('designer');
    expect(profileFromBriefing('plain briefing text')).toBeNull();
    expect(profileFromBriefing(JSON.stringify({ plan: { requirements: [] } }))).toBeNull();

    const { ledger } = tempLedger();
    ledger.addJob({ id: 'job-profile', repo: 'game-fixture', title: 'A heist', briefing: JSON.stringify({ heist: { profile: 'designer' } }) });
    const resolved = { profile: 'designer', runtime: 'pi' as const, model: 'astern/astra', thinkingLevel: 'high' };
    ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-profile', payload: taskProfileEventPayload(resolved) });
    expect(persistedTaskProfile(ledger, 'job-profile')).toEqual(resolved);
    expect(taskProfileSpawnOptions(ledger, 'job-profile', JSON.stringify({ heist: { profile: 'designer' } }))).toEqual({
      runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer',
    });
    // A job with no record and a briefing naming none sends no options.
    expect(taskProfileSpawnOptions(ledger, 'missing', 'ordinary briefing')).toEqual({});
    // #799: the record is the authority: a profile named on the request is
    // in no briefing, and the job still respawns on it.
    expect(taskProfileSpawnOptions(ledger, 'job-profile', 'ordinary briefing')).toEqual({
      runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer',
    });
    expect(() => taskProfileSpawnOptions(ledger, 'job-profile', JSON.stringify({ heist: { profile: 'engineer' } })))
      .toThrow(/carries task profile "engineer" but its recorded assignment is "designer"/u);
    // A briefing that requests a profile with no recorded assignment fails loud.
    ledger.addJob({ id: 'job-no-event', repo: 'game-fixture', title: 'Missing', briefing: JSON.stringify({ heist: { profile: 'designer' } }) });
    expect(() => taskProfileSpawnOptions(ledger, 'job-no-event', JSON.stringify({ heist: { profile: 'designer' } })))
      .toThrow(/carries task profile "designer" but has no recorded task-profile assignment/u);
    // A malformed recorded event is refused, never treated as no profile.
    ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-no-event', payload: { profile: 'designer', runtime: 'pi' } });
    expect(() => persistedTaskProfile(ledger, 'job-no-event')).toThrow(/malformed task-profile record/u);
  });
});

describe('task profiles follow the owner\'s roles on Pi', () => {
  const roles = `
[models.roles]
minion = "my-provider/minion-model"
perkins = "my-provider/review-model"
[thinking.roles]
minion = "high"
perkins = "low"
`;

  it('resolves every built-in profile to the pi role binding on a Pi-only config', () => {
    const config = configWith(`[runtimes]\ndefault = "pi"\n${roles}`);
    const minion = resolveSpawnPolicy(config, 'pi', 'minion');
    const perkins = resolveSpawnPolicy(config, 'pi', 'perkins');
    expect(minion).toMatchObject({ model: 'my-provider/minion-model', thinkingLevel: 'high' });
    for (const name of ['designer', 'engineer', 'quick']) {
      expect(resolveTaskProfile(config, name, 'minion')).toEqual({ profile: name, runtime: 'pi', model: minion.model, thinkingLevel: minion.thinkingLevel });
    }
    expect(resolveTaskProfile(config, 'reviewer', 'perkins')).toEqual({ profile: 'reviewer', runtime: 'pi', model: perkins.model, thinkingLevel: perkins.thinkingLevel });
    expect(heistProfileChoices(config).map((choice) => `${choice.profile}:${choice.runtime}/${choice.model}`)).toEqual([
      'designer:pi/my-provider/minion-model', 'engineer:pi/my-provider/minion-model', 'quick:pi/my-provider/minion-model',
    ]);
  });

  it('keeps the built-ins where the matching role runs on claude-code, per role', () => {
    const claude = configWith('[runtimes]\ndefault = "claude-code"\n');
    expect(['designer', 'engineer', 'quick', 'reviewer'].map((name) => {
      const resolved = resolveTaskProfile(claude, name, name === 'reviewer' ? 'perkins' : 'minion');
      return `${name}:${resolved.runtime}/${resolved.model}`;
    })).toEqual(['designer:claude-code/fable', 'engineer:claude-code/opus', 'quick:claude-code/sonnet', 'reviewer:claude-code/opus']);
    // Builders on Pi, Perkins on claude-code: only the reviewer keeps its built-in.
    const mixed = configWith(`[runtimes]\ndefault = "claude-code"\n[runtimes.roles]\nminion = "pi"\n${roles}`);
    expect(resolveTaskProfile(mixed, 'engineer', 'minion')).toMatchObject({ runtime: 'pi', model: 'my-provider/minion-model', thinkingLevel: 'high' });
    expect(resolveTaskProfile(mixed, 'reviewer', 'perkins')).toMatchObject({ runtime: 'claude-code', model: 'opus' });
  });

  it('lets a profile the owner configured win, even one written with the built-in values, and keeps it on regeneration', () => {
    const toml = `managed_repos = ["game-fixture"]\n[runtimes]\ndefault = "pi"\n${roles}[game_dev]\nrepos = ["game-fixture"]\n[game_dev.profiles.designer]\nruntime = "claude-code"\nmodel = "fable"\n`;
    const config = configWith(toml);
    expect(resolveTaskProfile(config, 'designer', 'minion')).toMatchObject({ runtime: 'claude-code', model: 'fable' });
    expect(resolveTaskProfile(config, 'engineer', 'minion')).toMatchObject({ runtime: 'pi', model: 'my-provider/minion-model' });
    const dir = tempDir();
    const values = { instanceDir: dir, workspaceRoot: join(dir, 'code'), managedRepos: ['game-fixture'], host: '127.0.0.1', port: 7665, token: 'token-example',
      runtime: 'pi' as const, model: 'provider/model-a', thinkingLevel: 'medium', roles: {}, home: dir };
    const regenerated = renderReferenceConfig(values, config);
    expect(regenerated).toContain('[game_dev.profiles.designer]\nruntime = "claude-code"\nmodel = "fable"\n');
    writeFileSync(configPathFor(dir), regenerated, 'utf-8');
    expect(resolveTaskProfile(loadConfig({ GRU_COMMAND_HOME: dir }, dir), 'designer', 'minion')).toMatchObject({ runtime: 'claude-code', model: 'fable' });
    // The reference says how a built-in resolves.
    const fresh = renderReferenceConfig(values).replace(/\n# /gu, ' ');
    expect(fresh).toContain('A built-in applies only where its role (minion for designer, engineer and quick; perkins for reviewer) runs on claude-code; where that role runs on pi, a built-in you have not set here uses that role\'s runtime, model and thinking.');
  });
});

describe('game-dev runtime CLI check at startup', () => {
  it('warns the owner once when a task profile names a runtime whose CLI is missing, marks its choice, and never refuses', () => {
    const config = configWith(`
managed_repos = ["game-fixture"]
[game_dev]
repos = ["game-fixture"]
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
[game_dev.profiles.art]
runtime = "pi"
model = "astern/astra"
`);
    const installed = (runtime: RuntimeId): boolean => runtime !== 'pi';
    expect(heistProfileChoices(config, installed).map((choice) => [choice.profile, choice.installed])).toEqual([
      ['designer', false], ['engineer', undefined], ['quick', undefined],
    ]);
    expect(heistProfileChoices(config)[0]).not.toHaveProperty('installed');

    const bus = new EventBus();
    const db = new LedgerDb(tempDir());
    runs.push(() => db.close());
    const ledger = new LedgerApi(db.handle, { bus });
    const notifications = new NotificationCenter({ ledger, bus });
    const lines: string[] = [];
    const log = (_level: string, msg: string) => { lines.push(msg); };
    expect(reportGameDevRuntimes({ config, installed, notifications, log })).toEqual([{ runtime: 'pi', binary: 'pi', profiles: ['art', 'designer'] }]);
    // A restart with the same gap reuses the one open notice.
    reportGameDevRuntimes({ config, installed, notifications, log });
    const rows = ledger.listNotifications({ limit: 20 }).filter((row) => row.kind === GAME_DEV_RUNTIME_MISSING_KIND);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routing: 'needs-owner', severity: 'error', title: 'A game task profile names a runtime that is not installed' });
    expect(rows[0]!.detail).toContain('art, designer use pi, but its CLI `pi` was not found on PATH');
    expect(lines).toContain('game-dev task profile runtime not installed');
    // Installed now: the notice clears.
    expect(reportGameDevRuntimes({ config, installed: () => true, notifications, log })).toEqual([]);
    expect(ledger.getNotification(rows[0]!.id)?.resolvedAt).not.toBeNull();
    // No game repository: nothing is checked.
    const checked: RuntimeId[] = [];
    expect(reportGameDevRuntimes({ config: configWith(''), installed: (runtime) => { checked.push(runtime); return false; }, notifications, log })).toEqual([]);
    expect(checked).toEqual([]);
  });
});

describe('game plan heist profiles', () => {
  it('parses profiles in a game Blueprint, requires one on every heist, and refuses one in software', () => {
    const base = { ...gameBuildDocument('designer'), flow: null };
    const parsed = parseBlueprintDocument(base, {
      previous: null, cards: [], gameDev: true,
    });
    expect(parsed.build!.heists.every((heist) => heist.profile === 'designer')).toBe(true);

    const missing = { ...(pantryPalAgreedDocument() as unknown as BlueprintDocument), flow: null };
    expect(() => parseBlueprintDocument(missing, { previous: null, cards: [], gameDev: true }))
      .toThrow(/needs a task profile/u);
    expect(() => parseBlueprintDocument(base, { previous: null, cards: [] }))
      .toThrow(/is only for a game-dev repository/u);
    expect(() => parseBlueprintDocument({ ...base, build: { heists: base.build!.heists.map((heist) => ({ ...heist, profile: 'wizard' })) } }, {
      previous: null, cards: [], gameDev: true,
    })).toThrow(/profile: must be one of designer, engineer, quick/u);

    const gameMarkdown = parseBlueprintDocument(base, { previous: null, cards: [], gameDev: true });
    expect(JSON.stringify(gameMarkdown)).toContain('"profile":"designer"');
  });

  it('carries the chosen profile through approval into the frozen briefing and lets the owner override it before approval', async () => {
    const home = tempDir();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester', `
managed_repos = ["pantry"]
[game_dev]
repos = ["pantry"]
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
`);
    const fixture = await handoffFixture({
      gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(config) },
    });
    const doc = gameBuildDocument('engineer');
    const planId = fixture.agreedPlan('pantry', doc as unknown as Record<string, unknown>);
    const view = await fixture.buildView(planId);
    expect(view.gameDev).toBe(true);
    expect(view.profiles?.map((choice) => choice.profile)).toEqual(['designer', 'engineer', 'quick']);
    expect(view.profiles?.find((choice) => choice.profile === 'designer')).toMatchObject({ runtime: 'pi', model: 'astern/astra' });
    expect(view.heists.find((heist) => heist.key === 'shared-list')?.profile).toBe('engineer');

    const reply = await fixture.approve(planId, ['shared-list'], { profiles: { 'shared-list': 'designer' } });
    expect(reply.status).toBe(200);
    const entry = entriesByHeist(fixture).get('shared-list')!;
    const briefing = JSON.parse(entry.briefing) as { heist: { profile?: string } };
    expect(briefing.heist.profile).toBe('designer');
    expect(fixture.ledger.planBuildState(planId)?.approval.profileOverrides).toEqual({ 'shared-list': 'designer' });
    const after = await fixture.buildView(planId);
    expect(after.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ profile: 'designer', handover: 'handed-over' });

    // Intake validation takes the explicit mode: profiles are accepted for
    // game repositories and refused for software in the same plan shape.
    const source = fixture.ledger.planBuildSource(planId, 1);
    const capture = planBuildCapture(source);
    const intakePlan = planBuildIntakePlan(source, capture);
    expect(() => validatePlan(intakePlan, capture)).toThrow(/only for a game-dev repository/u);
    expect(validatePlan(intakePlan, capture, { gameDev: true })).toEqual(intakePlan);

    const planView = await fixture.call('GET', `/api/plans/${planId}`);
    expect((planView.body['plan'] as { gameDev?: boolean }).gameDev).toBe(true);
    const listed = await fixture.call('GET', '/api/plans');
    expect((listed.body['plans'] as { id: string; gameDev?: boolean }[]).find((plan) => plan.id === planId)?.gameDev).toBe(true);
  });

  it('refuses a profile override in software, unknown heist keys, and a game plan missing profiles', async () => {
    const software = await handoffFixture();
    const softwarePlan = software.agreedPlan();
    const refused = await software.approve(softwarePlan, ['shared-list'], { profiles: { 'shared-list': 'designer' } });
    expect(refused).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(String(refused.body['detail'])).toContain('game-dev');

    const game = await handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(configWith('')) } });
    const gamePlan = game.agreedPlan('pantry', gameBuildDocument('engineer') as unknown as Record<string, unknown>);
    const unknown = await game.approve(gamePlan, ['shared-list'], { profiles: { 'not-a-heist': 'designer' } });
    expect(unknown).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(String(unknown.body['detail'])).toContain('not a heist');

    // A plan agreed while software, then its repo marked game: approval refuses until Margo adds profiles.
    const marked = await handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(configWith('')) } });
    const softwareDoc = pantryPalAgreedDocument();
    const markedPlan = marked.agreedPlan('pantry', softwareDoc, [], false);
    const missing = await marked.approve(markedPlan, ['shared-list']);
    expect(missing).toMatchObject({ status: 409, body: { error: 'build_refused' } });
    expect(String(missing.body['detail'])).toContain('task profile');
  });

  it('agrees a game plan\'s draft on the Plan page: its heists keep their profiles, the view says ready, and the approval takes it (#808)', async () => {
    const game = await handoffFixture({ status: true, gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(configWith('')) } });
    const planId = game.agreedPlan('pantry', { ...(gameBuildDocument('designer') as unknown as Record<string, unknown>), shape: 'drafting' });
    const read = await game.buildView(planId);
    expect([read.shape, read.agree]).toEqual(['drafting', { ready: true, words: null }]);
    // GC's status reader reads it as a game plan too: the summary says what
    // the view says, on the plans list as on the view (#808 A3).
    const listed = ((await game.call('GET', '/api/plans')).body['plans'] as { id: string; build: { agreeable?: boolean } | null }[]).find((item) => item.id === planId)?.build?.agreeable;
    expect([read.status?.summary.agreeable, listed]).toEqual([true, true]);
    expect(await game.agree(planId)).toEqual({ status: 200, body: { revision: 2 } });
    const agreed = game.ledger.getPlanBlueprint(planId, 2);
    if (agreed.format !== 2) throw new Error('a document revision was expected');
    expect([agreed.document.shape, agreed.document.build?.heists.map((heist) => heist.profile)]).toEqual(['agreed', ['designer', 'designer', 'designer', 'designer', 'designer']]);
    expect((await game.approve(planId, ['shared-list'])).status).toBe(200);
  });

  it('rejects a heist profile written through the Plan route for a software repository', async () => {
    const fixture = await handoffFixture();
    expect(() => fixture.agreedPlan('pantry', gameBuildDocument('engineer') as unknown as Record<string, unknown>, [], false))
      .toThrow(/only for a game-dev repository/u);
    const planId = fixture.agreedPlan();
    const view = await fixture.buildView(planId);
    expect(view.gameDev).toBeUndefined();
    expect(view.profiles).toBeUndefined();
    expect(view.heists.every((heist) => heist.profile === undefined)).toBe(true);
  });

  it('normalizes redundant profile entries, records overrides only for heists handed over now, and refuses post-handoff changes', async () => {
    const config = configWith('');
    const doc = gameBuildDocument('engineer') as unknown as Record<string, unknown>;
    const fixture = async () => handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(config) } });
    // A Blueprint-equal override hashes the same as omitting it.
    const a = await fixture();
    const b = await fixture();
    const planA = a.agreedPlan('pantry', doc);
    const planB = b.agreedPlan('pantry', doc);
    const withRedundant = await a.approve(planA, ['shared-list'], { profiles: { 'shared-list': 'engineer' } });
    const omitted = await b.approve(planB, ['shared-list']);
    expect([withRedundant.status, omitted.status]).toEqual([200, 200]);
    expect((withRedundant.body['approval'] as { approvalId: string }).approvalId)
      .toBe((omitted.body['approval'] as { approvalId: string }).approvalId);
    expect(a.ledger.planBuildState(planA)?.approval.profileOverrides).toBeUndefined();

    // An override for an unticked heist is not recorded; only handed-over heists are.
    const c = await fixture();
    const planC = c.agreedPlan('pantry', doc);
    const partial = await c.approve(planC, ['shared-list'], {
      profiles: { 'shared-list': 'designer', 'quick-add': 'quick' },
    });
    expect(partial.status).toBe(200);
    expect(c.ledger.planBuildState(planC)?.approval.profileOverrides).toEqual({ 'shared-list': 'designer' });
    expect((await c.buildView(planC)).heists.find((heist) => heist.key === 'quick-add')?.profile).toBe('engineer');

    // A post-handoff profile change is refused, not silently applied.
    const afterHandoff = await c.approve(planC, ['barcode-scanning'], { profiles: { 'shared-list': 'quick' } });
    expect(afterHandoff).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(String(afterHandoff.body['detail'])).toContain('handed over');

    // The owner can still approve the rest with its own override; the
    // recorded override for the already handed-over heist stays carried.
    const rest = await c.approve(planC, ['barcode-scanning'], { profiles: { 'barcode-scanning': 'quick' } });
    expect(rest.status).toBe(200);
    expect(c.ledger.planBuildState(planC)?.approval.profileOverrides).toEqual({ 'shared-list': 'designer', 'barcode-scanning': 'quick' });
  });

  it('gives Blueprint-copy and take-out heists their profile on the pipeline entry, never in the briefing, and every game job records one (#799)', async () => {
    const config = configWith(`
managed_repos = ["pantry"]
[game_dev]
repos = ["pantry"]
`);
    const fixture = await handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(config) } });
    const doc = gameBuildDocument('engineer');
    const planId = fixture.agreedPlan('pantry', doc as unknown as Record<string, unknown>);
    expect((await fixture.approve(planId, ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'])).status).toBe(200);
    const entries = entriesByHeist(fixture);
    const copy = fixture.ledger.getPipelineEntry(entries.get(BLUEPRINT_FILE_HEIST)!.id)!;
    // The Blueprint copy writes one file: quick, named on the entry. Its
    // briefing (and so its identity and hash) names none.
    expect(copy.profile).toBe('quick');
    expect(profileFromBriefing(copy.briefing)).toBeNull();

    // A take-out removes built work: engineer, on the entry too.
    fixture.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = 'job-offline-base' WHERE id = ?").run(entries.get('offline-ticks')!.id);
    const next = {
      ...(doc as unknown as Record<string, unknown>),
      build: {
        heists: doc.build!.heists.map((heist) => heist.key === 'offline-ticks' ? { ...heist, key: 'offline' } : heist),
      },
    };
    fixture.ledger.recordPlanBlueprint(planId, { document: next }, undefined, { gameDev: true });
    const takeOut = await fixture.approve(planId, ['plan.take-out.offline-ticks'], { blueprintFile: false });
    expect(takeOut.status).toBe(200);
    const outEntry = fixture.ledger.listPipelineEntries().find((entry) => (JSON.parse(entry.briefing) as { heist: { id: string } }).heist.id === 'plan.take-out.offline-ticks')!;
    expect(outEntry.profile).toBe('engineer');
    expect(profileFromBriefing(outEntry.briefing)).toBeNull();

    // Every entry the Plan room froze for the game repository names a
    // profile (the plan's own heists in their briefing), and each job its
    // admission dispatches records the assignment.
    const all = fixture.ledger.listPipelineEntries().filter((entry) => entry.state !== 'admitted');
    expect(all.length).toBeGreaterThan(5);
    const seen: SpawnOptions[] = [];
    const dispatch = new DispatchService({
      ledger: fixture.ledger,
      worktrees: new InMemoryWorktreePort(join(fixture.root, 'lanes-799'), fixture.ledger),
      resolveTaskProfile: (name) => resolveTaskProfile(config, name, 'minion'),
      nameableTaskProfiles: () => nameableTaskProfiles(config),
      isGameRepo: (repo) => repo === 'pantry',
      spawner: async (_role, options): Promise<AgentHandle> => {
        seen.push(options ?? {});
        return fakeHandle(`agent-${String(seen.length)}`, []);
      },
    });
    for (const entry of all) expect(entry.profile ?? profileFromBriefing(entry.briefing), entry.title).not.toBeNull();
    // Admit every one now (what each waits on is not this test's subject).
    fixture.db.handle.prepare("UPDATE pipeline_entries SET prerequisites = '[]'").run();
    const admitting = new PipelineService({
      ledger: fixture.ledger, dispatch, capacity: () => ({ capacity: 16, occupied: 0, queued: 0, available: 16 }),
    });
    runs.push(() => admitting.dispose());
    for (let pass = 0; pass < all.length && fixture.ledger.listPipelineEntries({ states: ['waiting', 'ready'] }).length > 0; pass += 1) {
      admitting.schedule();
      await admitting.whenIdle();
    }
    for (const entry of all) {
      expect(fixture.ledger.getPipelineEntry(entry.id)?.state, entry.title).toBe('admitted');
      expect(persistedTaskProfile(fixture.ledger, entry.id)?.profile, entry.title).toBe(entry.profile ?? profileFromBriefing(entry.briefing));
    }
    // Each spawn runs on its job's record: runtime, model and thinking too.
    const order = (items: readonly Record<string, unknown>[]) => items.map((item) => JSON.stringify(item)).sort();
    expect(order(seen.map((options) => ({ profile: options.taskProfile, runtime: options.runtimeId, model: options.model, thinkingLevel: options.thinkingLevel }))))
      .toEqual(order(all.map((entry) => ({ ...persistedTaskProfile(fixture.ledger, entry.id)! }))));
    expect(seen.every((options) => options.runtimeId !== undefined && options.model !== undefined)).toBe(true);

    // A software plan's Blueprint copy names none: its frozen record is as before.
    const software = await handoffFixture();
    const softwarePlan = software.agreedPlan();
    expect((await software.approve(softwarePlan, ['shared-list'])).status).toBe(200);
    const softwareCopy = software.ledger.getPipelineEntry(entriesByHeist(software).get(BLUEPRINT_FILE_HEIST)!.id)!;
    expect(softwareCopy.profile).toBeNull();
    const frozen = (software.db.handle.prepare("SELECT record FROM intake_reviews WHERE status = 'approved'").all() as { record: string }[])
      .flatMap((row) => (JSON.parse(row.record) as { entries: Record<string, unknown>[] }).entries);
    expect(frozen.length).toBeGreaterThan(0);
    expect(frozen.some((entry) => Object.hasOwn(entry, 'profile'))).toBe(false);
  });

  it('resolves a profile on a fix-directive resume/restart from the job contract and recorded assignment', async () => {
    const { ledger, dir } = tempLedger();
    const briefing = JSON.stringify({ heist: { id: 'shared-list', title: 'Shared list', profile: 'designer' } });
    ledger.addJob({ id: 'job-fix-resume', repo: 'game-fixture', title: 'Shared list', briefing });
    ledger.appendCustomEvent({
      kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-fix-resume',
      payload: taskProfileEventPayload({ profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' }),
    });
    const repoPath = join(dir, 'game-fixture');
    mkdirSync(repoPath, { recursive: true });
    const worktrees = new InMemoryWorktreePort(join(dir, 'lanes-fix'), ledger);
    await worktrees.createJobWorktree({ repoPath, jobId: 'job-fix-resume' });
    const seen: SpawnOptions[] = [];
    const routed = await routeFixDirectiveToMinion({
      registry: {
        getHandle: () => null,
        spawn: async (_role, options) => {
          seen.push(options ?? {});
          return fakeHandle('agent-fix', []);
        },
        disposeHandle: async () => {},
      },
      ledger,
      worktrees,
      jobId: 'job-fix-resume',
      directive: 'continue the work',
      signal: new AbortController().signal,
      contract: briefing,
    });
    expect(routed.delivered).toBe(true);
    expect(seen[0]).toMatchObject({ runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer' });
  });
});

/** The build plan with each heist's profile set by `profileOf` (none when it
 * gives undefined). */
/** Admits plan entry `entryId` through a real pipeline and dispatcher on
 * `config`, and returns what its minion was spawned with. */
async function admitEntry(h: HandoffFixture, entryId: string, config: GruCommandConfig, gameRepos: readonly string[]): Promise<SpawnOptions | undefined> {
  const seen: SpawnOptions[] = [];
  const dispatch = new DispatchService({
    ledger: h.ledger,
    worktrees: new InMemoryWorktreePort(join(h.root, `lanes-${entryId}`), h.ledger),
    resolveTaskProfile: (name) => resolveTaskProfile(config, name, 'minion'),
    isGameRepo: (repo) => gameRepos.includes(repo),
    spawner: async (_role, options): Promise<AgentHandle> => { seen.push(options ?? {}); return fakeHandle(`agent-${entryId}`, []); },
  });
  h.db.handle.prepare("UPDATE pipeline_entries SET prerequisites = '[]' WHERE id = ?").run(entryId);
  const admitting = new PipelineService({ ledger: h.ledger, dispatch, capacity: () => ({ capacity: 4, occupied: 0, queued: 0, available: 4 }) });
  runs.push(() => admitting.dispose());
  admitting.schedule();
  await admitting.whenIdle();
  expect(h.ledger.getPipelineEntry(entryId)?.state).toBe('admitted');
  return seen.find((options) => options.cwd?.endsWith(`job-${entryId}`) === true);
}

function withProfiles(doc: Record<string, unknown>, profileOf: (key: string) => string | undefined): Record<string, unknown> {
  const build = doc['build'] as { heists: Record<string, unknown>[] };
  return {
    ...doc,
    build: {
      ...build,
      heists: build.heists.map((heist) => {
        const { profile: _profile, ...rest } = heist;
        const profile = profileOf(String(heist['key']));
        return profile === undefined ? rest : { ...rest, profile };
      }),
    },
  };
}

describe('a new game with no repository yet (the "This is a game" switch)', () => {
  const created = (planId: string, name: string) => ({
    planId, approvalId: `approval-${name}`, name, host: 'github.com', account: 'mona', url: `https://github.com/mona/${name}.git`, commit: 'c'.repeat(40), backup: null, ci: null,
  });

  it('saves the switch with a plan that has no repository yet, and refuses it with one', () => {
    const { ledger } = tempLedger();
    const game = ledger.createPlan({ name: 'Moon Base', game: true }, () => true);
    expect(game.game).toBe(true);
    expect(ledger.getPlanView(game.id).plan.game).toBe(true);
    expect(ledger.listPlans().find((plan) => plan.id === game.id)?.game).toBe(true);
    expect(ledger.listEventsAfter(0, { kinds: ['plan.created'], limit: 5 }).map((event) => event.payload)).toEqual([
      expect.objectContaining({ planId: game.id, game: true }),
    ]);
    const app = ledger.createPlan({ name: 'An app', game: false }, () => true);
    expect(app).not.toHaveProperty('game');
    expect(() => ledger.createPlan({ name: 'In a repo', repo: 'game-fixture', game: true }, () => true))
      .toThrow(/game is only for a plan with no repository yet/u);
    expect(() => ledger.createPlan({ name: 'Maybe', game: 'yes' }, () => true)).toThrow(/plan game must be true or false/u);
    // Its repository, once GC creates it, is a game plan's.
    expect(ledger.gamePlanRepos()).toEqual([]);
    ledger.recordPlanRepoCreated(created(game.id, 'moon-base'));
    ledger.recordPlanRepoCreated(created(app.id, 'an-app'));
    expect(ledger.gamePlanRepos()).toEqual(['moon-base']);
    expect(ledger.getPlanView(game.id).plan).toMatchObject({ repo: 'moon-base', game: true });
  });

  it('counts the repository GC creates for a game plan as a game repository until config lists it', () => {
    const bus = new EventBus();
    const db = new LedgerDb(tempDir());
    runs.push(() => db.close());
    const ledger = new LedgerApi(db.handle, { bus });
    const game = ledger.createPlan({ name: 'Moon Base', game: true }, () => true);
    const app = ledger.createPlan({ name: 'An app' }, () => true);
    const isGame = gameRepoLookup(configWith('managed_repos = ["game-fixture"]\n[game_dev]\nrepos = ["game-fixture"]\n'), ledger, bus);
    expect([isGame('game-fixture'), isGame('moon-base'), isGame('an-app')]).toEqual([true, false, false]);
    ledger.recordPlanRepoCreated(created(game.id, 'moon-base'));
    ledger.recordPlanRepoCreated(created(app.id, 'an-app'));
    expect([isGame('game-fixture'), isGame('moon-base'), isGame('an-app')]).toEqual([true, true, false]);
    // A restart reads it from the ledger.
    expect(gameRepoLookup(configWith(''), ledger, new EventBus())('moon-base')).toBe(true);
  });

  it('is a game plan from the first message: GAME DEV, profiles in the Blueprint and on the waves, and Margo\'s template', async () => {
    const h = await handoffFixture({ gameDev: { repos: [], profileChoices: heistProfileChoices(configWith('[runtimes]\ndefault = "claude-code"\n')) } });
    const made = await h.call('POST', '/api/plans', { name: 'Moon Base', game: true });
    expect(made.status).toBe(201);
    const planId = (made.body['plan'] as { id: string; game?: boolean }).id;
    expect(made.body['plan']).toMatchObject({ game: true, gameDev: true });
    const read = await h.call('GET', `/api/plans/${planId}`);
    expect((read.body['plan'] as { gameDev?: boolean }).gameDev).toBe(true);
    const listed = await h.call('GET', '/api/plans');
    expect((listed.body['plans'] as { id: string; gameDev?: boolean }[]).find((plan) => plan.id === planId)?.gameDev).toBe(true);
    // A software plan with no repository stays software.
    const app = await h.call('POST', '/api/plans', { name: 'An app' });
    expect(app.body['plan']).not.toHaveProperty('gameDev');
  });
});

describe('a repository turned game-dev with a plan in flight', () => {
  it('needs a profile only on heists the approval hands over for the first time', async () => {
    const gameRepos: string[] = [];
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(configWith('')) } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    // The owner adds the repository to [game_dev] repos and restarts.
    gameRepos.push('pantry');
    const rest = await h.approve(planId, ['barcode-scanning'], { profiles: { 'barcode-scanning': 'engineer' } });
    expect(rest.status).toBe(200);
    const briefing = JSON.parse(entriesByHeist(h).get('barcode-scanning')!.briefing) as { heist: { profile?: string } };
    expect(briefing.heist.profile).toBe('engineer');
    // A heist handed over now still needs one, by name.
    const none = await h.approve(planId, ['quick-add']);
    expect(none).toMatchObject({ status: 409, body: { error: 'build_refused' } });
    expect(String(none.body['detail'])).toContain('Quick add has none');
    expect(String(none.body['detail'])).not.toContain('Shared list');
  });

  it('hands a heist handed over before its repository turned game-dev over again on engineer, named on its entry, and its job records it (#799)', async () => {
    const gameRepos: string[] = [];
    const config = configWith('');
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(config) } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const first = h.ledger.getPipelineEntry(entriesByHeist(h).get('shared-list')!.id)!;
    expect(first.profile).toBeNull();
    // The owner adds the repository to [game_dev] repos; the job fails, and
    // the owner ticks the heist again.
    gameRepos.push('pantry');
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed' WHERE id = ?").run(first.id);
    const again = await h.approve(planId, ['shared-list']);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const second = h.ledger.getPipelineEntry(entriesByHeist(h).get('shared-list')!.id)!;
    expect(second.id).not.toBe(first.id);
    expect(second.profile).toBe('engineer');
    expect(profileFromBriefing(second.briefing)).toBeNull();
    // Admission dispatches it on engineer, and the job records it.
    const spawned = await admitEntry(h, second.id, config, gameRepos);
    const engineer = resolveTaskProfile(config, 'engineer', 'minion');
    expect(persistedTaskProfile(h.ledger, second.id)).toEqual(engineer);
    expect(spawned).toMatchObject({ taskProfile: 'engineer', runtimeId: engineer.runtime, model: engineer.model, thinkingLevel: engineer.thinkingLevel });
  });

  it('hands a heist over again on the profile its last hand-over ran on when a later version names none, never switching it to engineer (#799)', async () => {
    const gameRepos: string[] = [];
    const config = configWith('');
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(config) } });
    // Version 1 is saved while the repository is software; then it joins
    // [game_dev] repos and the owner picks designer for the shared list.
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    gameRepos.push('pantry');
    const picked = await h.approve(planId, ['shared-list'], { profiles: { 'shared-list': 'designer' } });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    const first = h.ledger.getPipelineEntry(entriesByHeist(h).get('shared-list')!.id)!;
    expect(profileFromBriefing(first.briefing)).toBe('designer');
    expect((await admitEntry(h, first.id, config, gameRepos))?.taskProfile).toBe('designer');
    // Margo saves version 2: every other heist gets a profile, the shared
    // list (handed over) none. Its job fails; the owner ticks it again.
    writeVersion(h, planId, (doc) => withProfiles(doc, (key) => (key === 'shared-list' ? undefined : 'engineer')));
    const view = await h.buildView(planId);
    expect(view.revision).toBe(2);
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed' WHERE id = ?").run(first.id);
    const again = await h.approve(planId, ['shared-list']);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const second = h.ledger.getPipelineEntry(entriesByHeist(h).get('shared-list')!.id)!;
    expect(second.id).not.toBe(first.id);
    expect([second.profile, profileFromBriefing(second.briefing)]).toEqual([null, 'designer']);
    // Its identity is the heist's: the profile is never part of it.
    expect(planEntryIdentity(second.briefing)).toBe(planEntryIdentity(first.briefing));
    const designer = resolveTaskProfile(config, 'designer', 'minion');
    expect(await admitEntry(h, second.id, config, gameRepos)).toMatchObject({ taskProfile: 'designer', runtimeId: designer.runtime, model: designer.model });
    expect(persistedTaskProfile(h.ledger, second.id)).toEqual(designer);
  });

  it('refuses by name, never as "interrupted", a hand-over whose task profile the pipeline cannot run (#799)', async () => {
    const gameRepos: string[] = [];
    // Config here cannot run engineer.
    const choices = heistProfileChoices(configWith('')).filter((choice) => choice.profile !== 'engineer');
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: choices } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    gameRepos.push('pantry');
    const first = entriesByHeist(h).get('shared-list')!;
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed' WHERE id = ?").run(first.id);
    const entries = h.ledger.listPipelineEntries().length;
    const refused = await h.approve(planId, ['shared-list']);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'build_refused' });
    expect(String(refused.body['detail'])).toMatch(/^GC cannot hand the heists of Pantry Pal over: unknown task profile "engineer"/u);
    // Nothing of it was written; the same approval meets the same refusal.
    expect(h.ledger.listPipelineEntries()).toHaveLength(entries);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(409);
  });

  it('takes a board approval that releases a heist with no profile only with the profile the board sends', async () => {
    const gameRepos: string[] = [];
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(configWith('')) } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    h.ledger.askPlanQuestions(planId, [{
      key: 'board-layout', kind: 'options', question: 'How should the pantry look?', context: 'The shared list is where you check what you have.',
      recommendation: 'A list reads quickest in the shop.', recommendedOption: 'list', board: { releases: ['barcode-scanning'] },
      options: ['list', 'grid'].map((id) => ({ id, label: id, consequence: `Choosing ${id} means this.`, tradeoffs: 'You give this up.' })),
    }]);
    gameRepos.push('pantry');
    const view = await h.buildView(planId);
    const decide = (extra: Record<string, unknown>) => h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['barcode-scanning'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'grid', note: null, cardRevision: 1 }, ...extra,
    });
    const bare = await decide({});
    expect(bare.status).toBe(409);
    expect(String(bare.body['detail'])).toContain('Barcode scanning has none');
    const sent = await decide({ profiles: { 'barcode-scanning': 'engineer' } });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect((JSON.parse(entriesByHeist(h).get('barcode-scanning')!.briefing) as { heist: { profile?: string } }).heist.profile).toBe('engineer');
  });

  it('lets Margo leave the heists handed over before without a profile', async () => {
    const gameRepos: string[] = [];
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(configWith('')) } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    gameRepos.push('pantry');
    writeVersion(h, planId, (doc) => withProfiles(doc, (key) => (key === 'shared-list' ? undefined : 'engineer')));
    expect(h.ledger.getPlanView(planId).blueprint?.revision).toBe(2);
    // A heist not handed over yet still needs one.
    expect(() => writeVersion(h, planId, (doc) => withProfiles(doc, (key) => (key === 'shared-list' || key === 'quick-add' ? undefined : 'engineer'))))
      .toThrow(/heists\[2\]\.profile/u);
  });

  it('reads a heist handed over as handed over when a version only names another profile', async () => {
    const gameRepos: string[] = [];
    const h = await handoffFixture({ gameDev: { repos: gameRepos, profileChoices: heistProfileChoices(configWith('')) } });
    const planId = h.agreedPlan('pantry', pantryPalAgreedDocument(), [], false);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    gameRepos.push('pantry');
    expect((await h.approve(planId, ['barcode-scanning'], { profiles: { 'barcode-scanning': 'engineer' } })).status).toBe(200);
    writeVersion(h, planId, (doc) => withProfiles(doc, () => 'designer'));
    const view = await h.buildView(planId);
    const read = (key: string) => view.heists.find((heist) => heist.key === key)!;
    expect([read('shared-list').handover, read('barcode-scanning').handover]).toEqual(['handed-over', 'handed-over']);
    expect([read('shared-list').changes, read('barcode-scanning').changes]).toEqual([[], []]);
    // Approving the rest hands neither over again.
    expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
    const heistIds = h.ledger.listPipelineEntries().map((entry) => (JSON.parse(entry.briefing) as { heist: { id: string } }).heist.id);
    expect(['shared-list', 'barcode-scanning', 'quick-add'].map((key) => heistIds.filter((id) => id === key).length)).toEqual([1, 1, 1]);
  });

  it('still matches a hand-over GC 1.1.1 recorded with the profile in its identity', async () => {
    const h = await handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(configWith('')) } });
    const planId = h.agreedPlan('pantry', withProfiles(pantryPalAgreedDocument(), () => 'engineer'));
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    // Rewrite the recorded identity the way GC 1.1.1 computed it: the heist
    // and its slice with the profile in, without version, policy and the like.
    const entry = entriesByHeist(h).get('shared-list')!;
    const parsed = JSON.parse(entry.briefing) as { heist: Record<string, unknown>; plan: Record<string, unknown> };
    const { version: _version, policy: _policy, followUp: _followUp, takeOut: _takeOut, ...slice } = parsed.plan;
    const recorded = digest(canonical({ heist: parsed.heist, plan: slice }));
    const row = h.db.handle.prepare("SELECT seq, payload FROM events WHERE kind = 'plan.build-approved' ORDER BY seq DESC LIMIT 1").get() as { seq: number; payload: string };
    const payload = JSON.parse(row.payload) as { handOvers: { key: string; identity: string }[] };
    const before = payload.handOvers.find((item) => item.key === 'shared-list')!;
    expect(before.identity).not.toBe(recorded);
    before.identity = recorded;
    h.db.handle.prepare('UPDATE events SET payload = ? WHERE seq = ?').run(JSON.stringify(payload), row.seq);
    expect((await h.buildView(planId)).heists.find((heist) => heist.key === 'shared-list')?.handover).toBe('handed-over');
    // Live updates waits on Shared list: the old record still counts as accepted.
    expect((await h.approve(planId, ['live-updates'])).status).toBe(200);
  });
});

describe('dispatch and runtime spawn honour task profiles', () => {
  it('resolves the profile once at dispatch, persists it, passes it to the spawner, and leaves software dispatch unchanged', async () => {
    // Builders on claude-code: the unset engineer built-in applies.
    const config = loadConfig({ GRU_COMMAND_HOME: tempDir() }, '/home/tester', `
managed_repos = ["game-fixture"]
[runtimes]
default = "claude-code"
[game_dev]
repos = ["game-fixture"]
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
thinking_level = "high"
`);
    const { ledger, dir } = tempLedger();
    const repoPath = join(dir, 'game-fixture');
    mkdirSync(repoPath, { recursive: true });
    const worktrees = new InMemoryWorktreePort(join(dir, 'lanes'), ledger);
    const seen: SpawnOptions[] = [];
    const prompts: string[] = [];
    let n = 0;
    const dispatch = new DispatchService({
      ledger,
      worktrees,
      resolveTaskProfile: (name) => resolveTaskProfile(config, name, 'minion'),
      isGameRepo: (repo) => repo === 'game-fixture',
      spawner: async (role, options): Promise<AgentHandle> => {
        seen.push(options ?? {});
        return fakeHandle(`agent-${++n}`, prompts);
      },
    });
    const briefing = JSON.stringify({ heist: { id: 'shared-list', title: 'Shared list', profile: 'designer' } });
    const outcome = await dispatch.dispatch({ jobId: 'job-game-1', repoPath, title: 'Shared list', briefing });
    expect(await outcome.settled).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer' });
    const event = ledger.latestJobEvent('job-game-1', JOB_TASK_PROFILE_EVENT);
    expect(event?.payload).toEqual({ profile: 'designer', runtime: 'pi', model: 'astern/astra', thinking_level: 'high' });
    expect(prompts[0]).toContain('Task profile: designer (pi, model astern/astra, thinking high)');

    // The built-in engineer profile resolves on claude-code without config overrides.
    await (await dispatch.dispatch({
      jobId: 'job-game-2', repoPath, title: 'Build it',
      briefing: JSON.stringify({ heist: { id: 'shared-list', title: 'Shared list', profile: 'engineer' } }),
    })).settled;
    expect(seen[1]).toMatchObject({ runtimeId: 'claude-code', model: 'opus', thinkingLevel: 'default', taskProfile: 'engineer' });
    expect(prompts[1]).toContain('Task profile: engineer (claude-code, model opus, thinking default)');

    // A software (no profile) dispatch carries no extra fields and records no profile event.
    const softwareRepoPath = join(dir, 'ordinary');
    mkdirSync(softwareRepoPath, { recursive: true });
    const seenSoftware: SpawnOptions[] = [];
    const dispatchSoftware = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes-software'), ledger),
      spawner: async (_role, options): Promise<AgentHandle> => {
        seenSoftware.push(options ?? {});
        return fakeHandle('agent-software', []);
      },
    });
    await (await dispatchSoftware.dispatch({ jobId: 'job-software-1', repoPath: softwareRepoPath, title: 'Ordinary', briefing: 'ordinary briefing' })).settled;
    expect(seenSoftware[0]?.taskProfile).toBeUndefined();
    expect(seenSoftware[0]?.runtimeId).toBeUndefined();
    expect(ledger.latestJobEvent('job-software-1', JOB_TASK_PROFILE_EVENT)).toBeNull();

    // #799: a direct job in a game repo that names no profile is refused
    // before any effect; it never runs on role config.
    const seenDirect: SpawnOptions[] = [];
    const dispatchDirect = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes-direct'), ledger),
      isGameRepo: () => true,
      spawner: async (_role, options): Promise<AgentHandle> => {
        seenDirect.push(options ?? {});
        return fakeHandle('agent-direct', []);
      },
    });
    await expect(dispatchDirect.dispatch({ jobId: 'job-direct-1', repoPath, title: 'Direct work', briefing: 'ordinary briefing' }))
      .rejects.toBeInstanceOf(TaskProfileMissingError);
    expect(seenDirect).toEqual([]);
    expect(ledger.getJob('job-direct-1')).toBeNull();
  });

  it('fails loud before any effect when a profile cannot resolve, and leaves a non-profile dispatch untouched', async () => {
    const { ledger, dir } = tempLedger();
    const repoPath = join(dir, 'game-fixture');
    mkdirSync(repoPath, { recursive: true });
    const dispatch = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes'), ledger),
      isGameRepo: () => true,
      spawner: async () => fakeHandle('never', []),
    });
    const briefing = JSON.stringify({ heist: { profile: 'designer' } });
    await expect(dispatch.dispatch({ jobId: 'job-no-resolver', repoPath, title: 'Heist', briefing }))
      .rejects.toThrow(/task profile "designer".*cannot resolve task profiles/u);
    expect(ledger.getJob('job-no-resolver')).toBeNull();
    // Dispatch refuses a profile briefing in a software repository before
    // any job or lane effect.
    const config = configWith('');
    const softwareDispatch = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes-software'), ledger),
      resolveTaskProfile: (name) => resolveTaskProfile(config, name, 'minion'),
      isGameRepo: () => false,
      spawner: async () => fakeHandle('never', []),
    });
    await expect(softwareDispatch.dispatch({ jobId: 'job-software-profile', repoPath, title: 'Heist', briefing }))
      .rejects.toThrow(/not in game_dev\.repos/u);
    expect(ledger.getJob('job-software-profile')).toBeNull();
  });

  it('uses the recorded runtime/model on resume and retry, and names the profile when the runtime cannot resolve it', async () => {
    const { ledger, dir } = tempLedger();
    ledger.addJob({ id: 'job-resume', repo: 'game-fixture', title: 'Resume me', briefing: JSON.stringify({ heist: { profile: 'designer' } }) });
    ledger.appendCustomEvent({
      kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-resume',
      payload: { profile: 'designer', runtime: 'pi', model: 'astern/astra', thinking_level: 'high' },
    });
    const lanePath = join(dir, 'lane');
    mkdirSync(lanePath, { recursive: true });
    const config = loadConfig({ GRU_COMMAND_HOME: tempDir() }, '/home/tester', `
managed_repos = ["game-fixture"]
[game_dev]
repos = ["game-fixture"]
`);
    const piSeen: SpawnOptions[] = [];
    const claudeSeen: SpawnOptions[] = [];
    const adapters: Record<RuntimeId, AgentRuntime> = {
      pi: fakeRuntimeAdapter('pi', piSeen),
      'claude-code': fakeRuntimeAdapter('claude-code', claudeSeen),
    };
    class FakeRegistry extends RuntimeRegistry {
      override runtimeFor(id: RuntimeId): AgentRuntime { return adapters[id]; }
      override runtimeIdFor(): RuntimeId { return 'claude-code'; }
    }
    const registry = new FakeRegistry({
      reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER,
      config,
      store: new SessionStore(join(dir, 'sessions')),
      taskProfileForJob: (jobId) => persistedTaskProfile(ledger, jobId),
      workflowRuntime: () => ({ cwd: lanePath, gameDev: true, jobId: 'job-resume' }),
    });
    const first = await registry.spawn('minion', { cwd: lanePath });
    await first.dispose();
    const second = await registry.spawn('minion', { cwd: lanePath, resumeFile: join(dir, 'resume.jsonl') });
    await second.dispose();
    expect(piSeen).toHaveLength(2);
    expect(claudeSeen).toHaveLength(0);
    for (const options of piSeen) {
      expect(options).toMatchObject({ model: 'astern/astra', thinkingLevel: 'high' });
    }

    // Runtime/model failure at spawn carries the profile name, never a fallback.
    const failing = new FakeRegistry({
      reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER,
      config,
      store: new SessionStore(join(dir, 'sessions-failure')),
      workflowRuntime: () => ({ cwd: lanePath, gameDev: false }),
    });
    const failingAdapters: Record<RuntimeId, AgentRuntime> = {
      pi: fakeRuntimeAdapter('pi', [], { fail: new Error('unknown model "astern/astra"') }),
      'claude-code': fakeRuntimeAdapter('claude-code', []),
    };
    (failing as unknown as { runtimeFor: (id: RuntimeId) => AgentRuntime }).runtimeFor = (id: RuntimeId) => failingAdapters[id];
    await expect(failing.spawn('minion', {
      cwd: lanePath, runtimeId: 'pi', model: 'astern/astra', taskProfile: 'designer',
    })).rejects.toMatchObject({
      name: 'TaskProfileError',
      message: expect.stringContaining('task profile "designer"'),
    });
    await expect(failing.spawn('minion', {
      cwd: lanePath, runtimeId: 'pi', model: 'astern/astra', taskProfile: 'designer',
    })).rejects.toThrow(/unknown model "astern\/astra"/u);

    // Game lanes without a recorded profile (Blueprint copy, take-out,
    // direct jobs, resumed jobs from before game mode) use role config.
    const roleSeen: SpawnOptions[] = [];
    const missingAdapters: Record<RuntimeId, AgentRuntime> = {
      pi: fakeRuntimeAdapter('pi', []),
      'claude-code': fakeRuntimeAdapter('claude-code', roleSeen),
    };
    class MissingRegistry extends RuntimeRegistry {
      override runtimeFor(id: RuntimeId): AgentRuntime { return missingAdapters[id]; }
      override runtimeIdFor(): RuntimeId { return 'claude-code'; }
    }
    const missing = new MissingRegistry({
      reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER,
      config,
      store: new SessionStore(join(dir, 'sessions-missing')),
      taskProfileForJob: () => null,
      workflowRuntime: () => ({ cwd: lanePath, gameDev: true, jobId: 'job-missing' }),
    });
    const plain = await missing.spawn('minion', { cwd: lanePath });
    await plain.dispose();
    expect(roleSeen).toHaveLength(1);
    expect(roleSeen[0]?.taskProfile).toBeUndefined();
    expect(roleSeen[0]?.runtimeId).toBeUndefined();
    expect(roleSeen[0]).toMatchObject({ model: 'default', thinkingLevel: 'default' });

    // A prompt-time Claude model failure names the profile (Claude reports
    // unknown models on the first turn, after spawn has returned).
    const promptSeen: SpawnOptions[] = [];
    const verdictAdapter: AgentRuntime = {
      id: 'claude-code',
      capabilities: caps,
      health: () => ({ state: 'ok' }),
      dispose: async () => {},
      spawn: async (role, opts = {}) => {
        promptSeen.push(opts);
        const inner = fakeRuntimeAdapter('claude-code', []).spawn(role, opts);
        const handle = await inner;
        return {
          ...handle,
          promptWithVerdict: async () => ({ ok: false, error: "There's an issue with the selected model (no-such-model)." }),
        };
      },
    };
    const promptFailure = new FakeRegistry({
      reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER,
      config,
      store: new SessionStore(join(dir, 'sessions-prompt')),
      workflowRuntime: () => ({ cwd: lanePath, gameDev: false }),
    });
    (promptFailure as unknown as { runtimeFor: (id: RuntimeId) => AgentRuntime }).runtimeFor = () => verdictAdapter;
    const promptHandle = await promptFailure.spawn('minion', {
      cwd: lanePath, runtimeId: 'claude-code', model: 'no-such-model', taskProfile: 'engineer',
    });
    await expect(promptHandle.promptWithVerdict?.('work')).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('task profile "engineer"'),
    });
    await expect(promptHandle.promptWithVerdict?.('work')).resolves.toMatchObject({
      error: expect.stringMatching(/selected model \(no-such-model\)/u),
    });
    await promptHandle.dispose();
  });
});

/** #799: a game config whose designer runs on Pi, with a ledger, a game
 * repository and a software one, and a dispatcher that records its spawns. */
function profileScene(toml = `
managed_repos = ["game-fixture", "ordinary"]
[models]
default = "claude-sonnet-5-5"
[runtimes]
default = "claude-code"
[game_dev]
repos = ["game-fixture"]
[game_dev.profiles.designer]
runtime = "pi"
model = "astern/astra"
thinking_level = "high"
`) {
  const config = loadConfig({ GRU_COMMAND_HOME: tempDir() }, '/home/tester', toml);
  const { ledger, dir } = tempLedger();
  const repoPath = join(dir, 'game-fixture');
  const softwarePath = join(dir, 'ordinary');
  mkdirSync(repoPath, { recursive: true });
  mkdirSync(softwarePath, { recursive: true });
  const seen: SpawnOptions[] = [];
  const prompts: string[] = [];
  let lanes = 0;
  const dispatcher = (resolveConfig: GruCommandConfig = config): DispatchService => new DispatchService({
    ledger,
    worktrees: new InMemoryWorktreePort(join(dir, `lanes-${String(++lanes)}`), ledger),
    resolveTaskProfile: (name) => resolveTaskProfile(resolveConfig, name, 'minion'),
    nameableTaskProfiles: () => nameableTaskProfiles(resolveConfig),
    isGameRepo: (repo) => isGameRepo(resolveConfig, repo),
    spawner: async (_role, options): Promise<AgentHandle> => {
      seen.push(options ?? {});
      return fakeHandle(`agent-${String(seen.length)}`, prompts);
    },
  });
  return { config, ledger, dir, repoPath, softwarePath, seen, prompts, dispatcher };
}

describe('#799 game task profiles on direct, child and internal dispatches', () => {
  it('runs a direct dispatch on the profile its request names: the designer runtime, model and thinking, recorded and answered', async () => {
    const s = profileScene();
    const outcome = await s.dispatcher().dispatch({
      jobId: 'pp3d-ecmp-look', repoPath: s.repoPath, title: 'Look review',
      briefing: 'Render three looks for the pipe junctions and compare them.', deliverable: 'artifact', profile: 'designer',
    });
    expect(await outcome.settled).toEqual({ ok: true });
    expect(s.seen[0]).toMatchObject({ runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer' });
    expect(s.ledger.latestJobEvent('pp3d-ecmp-look', JOB_TASK_PROFILE_EVENT)?.payload)
      .toEqual({ profile: 'designer', runtime: 'pi', model: 'astern/astra', thinking_level: 'high' });
    expect(outcome.taskProfile).toEqual({ profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' });
    expect(s.prompts[0]).toContain('Task profile: designer (pi, model astern/astra, thinking high)');
    // Not [models].default: the incident's model never reaches the spawn.
    expect(s.seen.some((options) => options.model === 'claude-sonnet-5-5')).toBe(false);

    // The request may repeat the briefing's profile; naming another is refused before any effect.
    const heist = JSON.stringify({ heist: { id: 'pipes', title: 'Pipes', profile: 'designer' } });
    await (await s.dispatcher().dispatch({ jobId: 'job-same', repoPath: s.repoPath, title: 'Pipes', briefing: heist, profile: 'designer' })).settled;
    expect(s.seen[1]).toMatchObject({ taskProfile: 'designer' });
    await expect(s.dispatcher().dispatch({ jobId: 'job-conflict', repoPath: s.repoPath, title: 'Pipes', briefing: heist, profile: 'engineer' }))
      .rejects.toThrow(/names task profile "engineer", but its briefing carries "designer"/u);
    expect(s.ledger.getJob('job-conflict')).toBeNull();
    // An unknown profile is refused by name, before any effect.
    await expect(s.dispatcher().dispatch({ jobId: 'job-unknown', repoPath: s.repoPath, title: 'Pipes', briefing: 'Build it.', profile: 'animator' }))
      .rejects.toThrow(/unknown task profile "animator"/u);
    expect(s.ledger.getJob('job-unknown')).toBeNull();
    expect(s.seen).toHaveLength(2);
  });

  it('refuses a game-repository dispatch that names no profile, listing what it can name, and never runs it on the role default', async () => {
    const s = profileScene();
    const refusal = await s.dispatcher().dispatch({
      jobId: 'job-unnamed', repoPath: s.repoPath, title: 'Look review', briefing: 'Render three looks.', deliverable: 'artifact',
    }).then(() => null, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(TaskProfileMissingError);
    const missing = refusal as TaskProfileMissingError;
    expect(missing.profile).toBeNull();
    expect(missing.profiles).toEqual([
      { profile: 'designer', runtime: 'pi', model: 'astern/astra' },
      { profile: 'engineer', runtime: 'claude-code', model: 'opus' },
      { profile: 'quick', runtime: 'claude-code', model: 'sonnet' },
      { profile: 'reviewer', runtime: 'claude-code', model: 'opus' },
    ]);
    expect(missing.message).toContain('game-dev repository "game-fixture" but names no task profile');
    expect(missing.message).toContain('designer (pi, model astern/astra), engineer (claude-code, model opus)');
    expect(s.seen).toEqual([]);
    expect(s.ledger.getJob('job-unnamed')).toBeNull();
    expect(s.ledger.latestJobEvent('job-unnamed', JOB_TASK_PROFILE_EVENT)).toBeNull();

    // A software repository that names a profile is still refused; one
    // that names none runs on role config as before.
    await expect(s.dispatcher().dispatch({ jobId: 'job-soft-named', repoPath: s.softwarePath, title: 'App', briefing: 'Build it.', profile: 'designer' }))
      .rejects.toThrow(/task profile "designer", but repository "ordinary" is not in game_dev\.repos/u);
    expect(s.ledger.getJob('job-soft-named')).toBeNull();
    await (await s.dispatcher().dispatch({ jobId: 'job-soft', repoPath: s.softwarePath, title: 'App', briefing: 'Build it.' })).settled;
    expect(s.seen[0]?.taskProfile).toBeUndefined();
    expect(s.seen[0]?.runtimeId).toBeUndefined();
    expect(s.ledger.latestJobEvent('job-soft', JOB_TASK_PROFILE_EVENT)).toBeNull();
  });

  it('copies a parent\'s recorded assignment to its child, runs a review child on reviewer, and refuses a child with nothing to copy', async () => {
    const s = profileScene();
    await (await s.dispatcher().dispatch({ jobId: 'job-parent', repoPath: s.repoPath, title: 'Pipes', briefing: 'Build the pipes.', profile: 'designer' })).settled;
    // Config changes after the parent was dispatched: the child copies the
    // parent's record exactly, it does not resolve designer again.
    const changed = loadConfig({ GRU_COMMAND_HOME: tempDir() }, '/home/tester', `
managed_repos = ["game-fixture"]
[game_dev]
repos = ["game-fixture"]
[game_dev.profiles.designer]
runtime = "claude-code"
model = "fable"
[game_dev.profiles.reviewer]
runtime = "pi"
model = "astern/critic"
thinking_level = "low"
`);
    await (await s.dispatcher(changed).dispatch({
      jobId: 'job-child', repoPath: s.repoPath, title: 'Pipe art', briefing: 'Draw the pipe art.', deliverable: 'artifact', parentJobId: 'job-parent',
    })).settled;
    expect(s.seen[1]).toMatchObject({ runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer' });
    expect(s.ledger.latestJobEvent('job-child', JOB_TASK_PROFILE_EVENT)?.payload)
      .toEqual(s.ledger.latestJobEvent('job-parent', JOB_TASK_PROFILE_EVENT)?.payload);

    // A review child runs on reviewer, resolved from config now and recorded
    // as its own, whatever its parent runs on.
    await (await s.dispatcher(changed).dispatch({
      jobId: 'job-review', repoPath: s.repoPath, title: 'Review the pipes', briefing: 'Review the pipes.', deliverable: 'review',
      parentJobId: 'job-parent', targetRef: 'https://example.invalid/pr/7', targetSha: 'a'.repeat(40),
    })).settled;
    expect(s.seen[2]).toMatchObject({ runtimeId: 'pi', model: 'astern/critic', thinkingLevel: 'low', taskProfile: 'reviewer' });
    expect(persistedTaskProfile(s.ledger, 'job-review')).toEqual({ profile: 'reviewer', runtime: 'pi', model: 'astern/critic', thinkingLevel: 'low' });

    // A parent dispatched before profiles were required has no record: a
    // review child still runs on reviewer; any other child is refused.
    s.ledger.addJob({ id: 'job-legacy', repo: 'game-fixture', title: 'Old work', briefing: 'Old work.' });
    await (await s.dispatcher().dispatch({
      jobId: 'job-legacy-review', repoPath: s.repoPath, title: 'Review old work', briefing: 'Review it.', deliverable: 'review',
      parentJobId: 'job-legacy', targetRef: 'https://example.invalid/pr/8', targetSha: 'b'.repeat(40),
    })).settled;
    expect(persistedTaskProfile(s.ledger, 'job-legacy-review')).toMatchObject({ profile: 'reviewer', runtime: 'claude-code', model: 'opus' });
    await expect(s.dispatcher().dispatch({
      jobId: 'job-legacy-child', repoPath: s.repoPath, title: 'Help', briefing: 'Help with it.', deliverable: 'artifact', parentJobId: 'job-legacy',
    })).rejects.toBeInstanceOf(TaskProfileMissingError);
    expect(s.ledger.getJob('job-legacy-child')).toBeNull();
  });

  it('applies an internal dispatcher\'s fallback profile in a game repository only, and runs a pipeline entry accepted before profiles as accepted', async () => {
    const s = profileScene();
    const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
    await (await s.dispatcher().dispatch({ jobId: 'job-fix', repoPath: s.repoPath, title: 'Fix the break-in', briefing: 'Fix it.', fallbackProfile: 'engineer' })).settled;
    expect(s.seen[0]).toMatchObject({ runtimeId: 'claude-code', model: 'opus', taskProfile: 'engineer' });
    expect(persistedTaskProfile(s.ledger, 'job-fix')?.profile).toBe('engineer');
    // A named profile beats the fallback.
    await (await s.dispatcher().dispatch({ jobId: 'job-fix-named', repoPath: s.repoPath, title: 'Fix', briefing: 'Fix it.', profile: 'quick', fallbackProfile: 'engineer' })).settled;
    expect(s.seen[1]).toMatchObject({ taskProfile: 'quick' });
    // On a software repository the fallback is ignored: no profile, no record.
    await (await s.dispatcher().dispatch({ jobId: 'job-soft-fix', repoPath: s.softwarePath, title: 'Fix', briefing: 'Fix it.', fallbackProfile: 'engineer' })).settled;
    expect(s.seen[2]?.taskProfile).toBeUndefined();
    expect(s.ledger.latestJobEvent('job-soft-fix', JOB_TASK_PROFILE_EVENT)).toBeNull();

    // Pipeline admission of an entry that names no profile anywhere: it was
    // accepted before one was required, so it runs as accepted, with a warning.
    const admitting = new DispatchService({
      ledger: s.ledger,
      worktrees: new InMemoryWorktreePort(join(s.dir, 'lanes-admit'), s.ledger),
      resolveTaskProfile: (name) => resolveTaskProfile(s.config, name, 'minion'),
      isGameRepo: (repo) => repo === 'game-fixture',
      spawner: async (_role, options): Promise<AgentHandle> => {
        s.seen.push(options ?? {});
        return fakeHandle('agent-admit', []);
      },
      log: (_level, msg, fields) => { logs.push({ msg, ...(fields === undefined ? {} : { fields }) }); },
    });
    await (await admitting.dispatch({ jobId: 'job-accepted', repoPath: s.repoPath, title: 'Old entry', briefing: 'Old entry.', acceptedWithoutProfile: true })).settled;
    expect(s.seen[3]?.taskProfile).toBeUndefined();
    expect(s.seen[3]?.runtimeId).toBeUndefined();
    expect(s.ledger.latestJobEvent('job-accepted', JOB_TASK_PROFILE_EVENT)).toBeNull();
    expect(logs).toContainEqual({
      msg: 'pipeline entry runs on role config: it was accepted before game task profiles were required of it',
      fields: { job: 'job-accepted', repo: 'game-fixture' },
    });
  });

  it('respawns a job whose profile came from its request on the record: fix directive, directive progress and supervisor restart, even once its repository leaves game mode', async () => {
    const s = profileScene();
    await (await s.dispatcher().dispatch({ jobId: 'job-look', repoPath: s.repoPath, title: 'Look', briefing: 'Render the looks.', profile: 'designer' })).settled;
    const recorded = { runtimeId: 'pi', model: 'astern/astra', thinkingLevel: 'high', taskProfile: 'designer' };
    // Fix directive: the contract is prose and names no profile.
    const worktrees = new InMemoryWorktreePort(join(s.dir, 'lanes-fix'), s.ledger);
    await worktrees.createJobWorktree({ repoPath: s.repoPath, jobId: 'job-look' });
    const respawned: SpawnOptions[] = [];
    const registry = {
      getHandle: () => null,
      spawn: async (_role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
        respawned.push(options ?? {});
        return fakeHandle('agent-fix', []);
      },
      disposeHandle: async () => {},
    };
    const routed = await routeFixDirectiveToMinion({
      registry, ledger: s.ledger, worktrees, jobId: 'job-look', directive: 'Try a warmer palette.', signal: new AbortController().signal, contract: 'Render the looks.',
    });
    expect(routed.delivered).toBe(true);
    expect(respawned[0]).toMatchObject(recorded);
    // Directive progress (checkpoint recovery) passes the job's contract
    // snapshot, the same prose: the record decides.
    expect(taskProfileSpawnOptions(s.ledger, 'job-look', 'Render the looks.\n\nAmendment 1: warmer.')).toEqual(recorded);
    // Supervisor restart: the same record.
    expect(restartTaskProfileSpawnOptions(s.ledger, 'job-look')).toEqual(recorded);

    // A job whose repository has left game mode: every path still respawns
    // it on its record, restarts included (the record is the authority).
    s.ledger.addJob({ id: 'job-left', repo: 'ordinary', title: 'Look', briefing: 'Render the looks.' });
    s.ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-left', payload: taskProfileEventPayload(persistedTaskProfile(s.ledger, 'job-look')!) });
    expect(isGameRepo(s.config, 'ordinary')).toBe(false);
    expect(restartTaskProfileSpawnOptions(s.ledger, 'job-left')).toEqual(recorded);
    expect(taskProfileSpawnOptions(s.ledger, 'job-left', 'Render the looks.')).toEqual(recorded);

    // A game job dispatched before profiles were required has no record and
    // keeps role config; so does a software job.
    s.ledger.addJob({ id: 'job-before', repo: 'game-fixture', title: 'Before', briefing: 'Old work.' });
    expect(restartTaskProfileSpawnOptions(s.ledger, 'job-before')).toEqual({});
    expect(taskProfileSpawnOptions(s.ledger, 'job-before', 'Old work.')).toEqual({});
    s.ledger.addJob({ id: 'job-app', repo: 'ordinary', title: 'App', briefing: 'App work.' });
    expect(restartTaskProfileSpawnOptions(s.ledger, 'job-app')).toEqual({});
    expect(restartTaskProfileSpawnOptions(s.ledger, 'job-missing')).toEqual({});
  });
});

describe('#799 production wiring in main.ts', () => {
  it('wires the enqueue door, the dispatcher\'s profiles, every internal fallback and the restart record into main.ts', () => {
    const main = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8');
    /** The block a construction opens, up to its closing line. */
    const block = (start: string, end = '\n  });'): string => {
      const at = main.indexOf(start);
      expect(at, start).toBeGreaterThanOrEqual(0);
      expect(main.indexOf(start, at + 1), `${start} is unique`).toBe(-1);
      return main.slice(at, main.indexOf(end, at));
    };
    // The enqueue door: without it every new game entry is admitted on role config.
    const pipeline = block('  pipeline = new PipelineService({');
    for (const line of [
      'taskProfiles: {',
      'isGameRepo: (repo) => isGame(repo),',
      "resolve: (profileName) => resolveTaskProfile(config, profileName, 'minion'),",
      'nameable: () => nameableTaskProfiles(config),',
    ]) expect(pipeline, line).toContain(line);
    const dispatcher = block('  const dispatcher = new DispatchService({');
    for (const line of [
      "resolveTaskProfile: (profileName) => resolveTaskProfile(config, profileName, 'minion'),",
      'nameableTaskProfiles: () => nameableTaskProfiles(config),',
      'isGameRepo: (repoName) => isGame(repoName),',
    ]) expect(dispatcher, line).toContain(line);
    // Every internal dispatcher names its fallback.
    expect(block('  dispatchFixHeist = (input) => dispatcher.dispatch({')).toContain('fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE,');
    expect(block('  dispatchOnboardingHeist = (input) => dispatcher.dispatch({')).toContain('fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE,');
    expect(block('    intakeSlicing: new IntakeSlicingService({', '\n    }),')).toContain('dispatch: (input) => dispatcher.dispatch({ ...input, fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE }),');
    expect(block('  const briefingReview = new BriefingReviewService({')).toContain('dispatch: (input) => dispatcher.dispatch({ ...input, fallbackProfile: REVIEWER_PROFILE }),');
    // Intake asks the same lookup (an intake heist in a game repository runs on engineer).
    expect(block('  const intake = new IntakeService({')).toContain('isGameRepo: (repoPath) => isGame(basename(repoPath)),');
    // A supervisor restart respawns on the job's record.
    expect(main).toContain('taskProfileSpawnOptionsFor: (jobId) => restartTaskProfileSpawnOptions(ledger, jobId),');
    expect(DEFAULT_BUILD_HEIST_PROFILE).toBe('engineer');
    expect(REVIEWER_PROFILE).toBe('reviewer');
  });
});

describe('game playbook and planning template', () => {
  it('loads the build playbook only for game-dev repos and leaves software prompts unchanged', async () => {
    const f = makeWorkflowLane();
    runs.push(() => rmSync(f.root, { recursive: true, force: true }));
    const game = createWorkflowSessionBinder(f.dataDir, () => f.lane, undefined, undefined, undefined, undefined, undefined, (repo) => repo === 'app')({ cwd: f.lane.path });
    const software = createWorkflowSessionBinder(f.dataDir, () => f.lane, undefined, undefined, undefined, undefined, undefined, () => false)({ cwd: f.lane.path });
    expect(game.gameDev).toBe(true);
    expect(game.managedSkills?.gameDevPlaybook).toBeDefined();
    expect(game.managedSkills?.gameDevPlaybook).toContain('AGENTS.md');
    expect(game.managedSkills?.gameDevPlaybook).toContain('real renders or real frames');
    expect(game.managedSkills?.gameDevPlaybook?.replace(/\s+/gu, ' ')).toContain('each target platform the project names (for example desktop, handheld, mobile, web)');
    expect(game.managedSkills?.gameDevPlaybook).not.toContain('Steam Deck');
    expect(game.managedSkills?.gameDevPlaybook).toContain('deterministic simulation');
    expect(game.managedSkills?.gameDevPlaybook).toContain('game test checklist');
    expect(game.managedSkills?.gameDevPlaybook).toContain('task profile');
    const gameNote = managedSkillsPromptNote(game.managedSkills!, 'pi');
    expect(gameNote).toContain('Game development build playbook');
    expect(gameNote).toContain('real renders or real frames');

    expect(software.gameDev).toBeUndefined();
    expect(software.managedSkills?.gameDevPlaybook).toBeUndefined();
    const softwareNote = managedSkillsPromptNote(software.managedSkills!, 'pi');
    expect(softwareNote).not.toContain('Game development build playbook');
    expect(softwareNote).not.toContain('target platform');
  });

  it('gives the Decision boards section to a designer heist only', async () => {
    const bundle = loadBundledWorkflowRuntime();
    const playbook = bundle.files.get(REQUIRED_GAME_DEV_WORKFLOW_FILE)?.toString('utf8') ?? '';
    const designer = bundle.files.get(REQUIRED_GAME_DESIGNER_WORKFLOW_FILE)?.toString('utf8') ?? '';
    expect(playbook).not.toContain('plan-board');
    expect(playbook).not.toContain('## Decision boards');
    expect(designer).toContain('## Decision boards');
    expect(designer).toContain('/plan-board');

    const f = makeWorkflowLane();
    runs.push(() => rmSync(f.root, { recursive: true, force: true }));
    const game = createWorkflowSessionBinder(f.dataDir, () => f.lane, undefined, undefined, undefined, undefined, undefined, (repo) => repo === 'app')({ cwd: f.lane.path });
    expect(game.managedSkills?.gameDesignerPlaybook).toBe(designer);
    const { ledger, dir } = tempLedger();
    for (const [jobId, profile] of [['job-designer', 'designer'], ['job-engineer', 'engineer']] as const) {
      ledger.addJob({ id: jobId, repo: 'app', title: jobId, briefing: JSON.stringify({ heist: { profile } }) });
      ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId, payload: { profile, runtime: 'claude-code', model: 'opus', thinking_level: 'default' } });
    }
    const config = loadConfig({ GRU_COMMAND_HOME: tempDir() }, '/home/tester', 'managed_repos = ["app"]\n[game_dev]\nrepos = ["app"]\n');
    const seen: SpawnOptions[] = [];
    const adapter = fakeRuntimeAdapter('claude-code', seen);
    class FakeRegistry extends RuntimeRegistry {
      override runtimeFor(): AgentRuntime { return adapter; }
      override runtimeIdFor(): RuntimeId { return 'claude-code'; }
    }
    const spawnFor = async (jobId: string, options: SpawnOptions = {}): Promise<SpawnOptions> => {
      const registry = new FakeRegistry({
        reviewOwnerCessation: NO_REVIEW_OWNER_LEDGER, config,
        store: new SessionStore(join(dir, `sessions-${jobId}-${seen.length}`)),
        taskProfileForJob: (id) => persistedTaskProfile(ledger, id),
        workflowRuntime: () => ({ ...game, jobId }),
      });
      await (await registry.spawn('minion', { cwd: f.lane.path, ...options })).dispose();
      return seen.at(-1)!;
    };
    // Resolved from the recorded profile (a resume) or passed at dispatch.
    const designerSkills = (await spawnFor('job-designer')).managedSkills!;
    expect(designerSkills.gameDesignerPlaybook).toBe(designer);
    expect(managedSkillsPromptNote(designerSkills, 'claude-code')).toContain('/plan-board');
    expect((await spawnFor('job-designer', { taskProfile: 'designer', runtimeId: 'claude-code', model: 'opus' })).managedSkills?.gameDesignerPlaybook).toBe(designer);
    const engineerSkills = (await spawnFor('job-engineer')).managedSkills!;
    expect(engineerSkills.gameDevPlaybook).toBe(playbook);
    expect(engineerSkills.gameDesignerPlaybook).toBeUndefined();
    expect(managedSkillsPromptNote(engineerSkills, 'claude-code')).not.toContain('plan-board');
    expect(managedSkillsPromptNote(engineerSkills, 'claude-code')).toContain('Game development build playbook');
  });

  it('ships the game planning template and adds it to a game plan turn only', () => {
    const bundle = loadBundledWorkflowRuntime();
    const playbook = bundle.files.get(REQUIRED_GAME_DEV_WORKFLOW_FILE)?.toString('utf8') ?? '';
    const template = bundle.files.get(REQUIRED_GAME_PLAN_WORKFLOW_FILE)?.toString('utf8') ?? '';
    expect(playbook).toContain('AGENTS.md');
    expect(template).toContain('Design pillars');
    expect(template).toContain('player experience');
    expect(template.replace(/\s+/gu, ' ')).toContain('each target platform the project names (for example desktop, handheld, mobile, web)');
    expect(template).not.toContain('Steam Deck');
    expect(template).toContain('Test plan');
    expect(template).toContain('"designer"');
    expect(template).toContain('"engineer"');
    expect(template).toContain('"quick"');
    expect(template).toContain('owner sees every heist\'s profile');

    const base: PlannerPromptInput = {
      plan: {
        id: 'plan-1', name: 'A game', repo: 'game-fixture', status: 'planning', blueprintRevision: 0,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
      ops: { baseUrl: 'http://127.0.0.1:1', configPath: '/tmp/gc-config.toml' },
      owed: [], recap: [], answered: [], questions: [],
    } as unknown as PlannerPromptInput;
    const plain = buildPlannerPrompt(base);
    expect(plain).not.toContain('game planning template');
    expect(buildPlannerPrompt({ ...base, gameTemplate: null })).toBe(plain);
    const withGame = buildPlannerPrompt({ ...base, gameTemplate: template });
    expect(withGame).toContain('This repository is in game-development mode.');
    expect(withGame).toContain('Game development planning template');
    expect(withGame).toContain('"designer"');
  });
});

describe('game-dev board projection', () => {
  it('marks game plans and jobs and carries the resolved task profile without changing software jobs', () => {
    const { ledger } = tempLedger();
    const bus = new EventBus();
    const plan = ledger.createPlan({ name: 'A game', repo: 'game-fixture' }, () => true);
    ledger.addJob({ id: 'job-game', repo: 'game-fixture', title: 'Shared list', briefing: '{}' });
    ledger.addJob({ id: 'job-software', repo: 'other-repo', title: 'Ordinary', briefing: 'ordinary' });
    const taskProfile = { profile: 'designer', runtime: 'pi' as const, model: 'astern/astra', thinkingLevel: 'high' };
    const engine = new BoardEngine({
      ledger, bus,
      isGameRepo: (repo) => repo === 'game-fixture',
      planBuilds: () => ({
        summaries: new Map([[plan.id, null]]),
        jobs: new Map([['job-game', { planId: plan.id, planName: plan.name, key: 'shared-list', title: 'Shared list', requirements: [], gameDev: true, profile: 'designer', taskProfile }]]),
      }),
    });
    const snapshot = engine.snapshot();
    const jobs = snapshot.repos.flatMap((repo) => repo.jobs);
    expect(jobs.find((job) => job.id === 'job-game')).toMatchObject({ gameDev: true, profile: 'designer', taskProfile });
    expect(jobs.find((job) => job.id === 'job-software')?.gameDev).toBeUndefined();
    expect(snapshot.plans?.find((row) => row.id === plan.id)?.gameDev).toBe(true);
  });
});

describe('planner game template wiring', () => {
  it('adds the game template to a game plan turn only, keyed by the plan repository', async () => {
    const { ledger } = tempLedger();
    const bus = new EventBus();
    const prompts: string[] = [];
    const listeners = new Set<(event: RuntimeEvent) => void>();
    const session = {
      id: 'margo-1',
      capabilities: { images: false },
      subscribe: (listener: (event: RuntimeEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      promptWithVerdict: async (text: string, _options?: PromptOptions): Promise<PromptTurnVerdict> => {
        prompts.push(text);
        for (const listener of [...listeners]) listener({ type: 'text_delta', delta: 'Noted.' });
        return { ok: true, error: null };
      },
      endBackgroundWait: async () => {},
    };
    const planGame = ledger.createPlan({ name: 'A game', repo: 'game-fixture' }, () => true);
    const planSoftware = ledger.createPlan({ name: 'An app', repo: 'software-fixture' }, () => true);
    const template = 'GAME TEMPLATE: design pillars, profiles designer and engineer.';
    const planner = createPlanner({
      ledger, bus, dataDir: tempDir(),
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:1', configPath: '/tmp/gc-config.toml' }),
      gameTemplate: (plan) => (plan.game === true || plan.repo === 'game-fixture' ? template : null),
    });
    runs.push(() => planner.dispose());
    planner.say(planGame.id, { text: 'Start the game.' });
    await planner.idle();
    planner.say(planSoftware.id, { text: 'Start the app.' });
    await planner.idle();
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(template);
    expect(prompts[0]).toContain('This repository is in game-development mode.');
    expect(prompts[1]).not.toContain(template);
    expect(prompts[1]).not.toContain('game-development mode');
    // A plan marked a game with no repository yet gets it from her first turn.
    const newGame = ledger.createPlan({ name: 'Moon Base', game: true }, () => true);
    planner.say(newGame.id, { text: 'A game about a moon base.' });
    await planner.idle();
    expect(prompts[2]).toContain(template);
    expect(prompts[2]).toContain('This project is a game: the owner marked it one when starting the plan. Use this game planning template:');
  });
});

describe('planner game template once per session', () => {
  it('sends the template on a fresh session, after a compaction and when the repository turns game-dev, and names it otherwise', async () => {
    const { ledger } = tempLedger();
    const bus = new EventBus();
    const prompts: string[] = [];
    const listeners = new Set<(event: RuntimeEvent) => void>();
    let compactNext = false;
    const sessionOf = (id: string) => ({
      id,
      capabilities: { images: false },
      subscribe: (listener: (event: RuntimeEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      promptWithVerdict: async (text: string, _options?: PromptOptions): Promise<PromptTurnVerdict> => {
        prompts.push(text);
        for (const listener of [...listeners]) {
          if (compactNext) listener({ type: 'compaction_end' } as RuntimeEvent);
          listener({ type: 'text_delta', delta: 'Noted.' });
        }
        compactNext = false;
        return { ok: true, error: null };
      },
      endBackgroundWait: async () => {},
    });
    let session = sessionOf('margo-1');
    const gameRepos = new Set(['game-fixture']);
    const planGame = ledger.createPlan({ name: 'A game', repo: 'game-fixture' }, () => true);
    const planLater = ledger.createPlan({ name: 'Later a game', repo: 'later-fixture' }, () => true);
    const template = 'GAME TEMPLATE: design pillars, profiles designer and engineer.';
    const planner = createPlanner({
      ledger, bus, dataDir: tempDir(),
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:1', configPath: '/tmp/gc-config.toml' }),
      gameTemplate: (plan) => (plan.repo !== null && gameRepos.has(plan.repo) ? template : null),
    });
    runs.push(() => planner.dispose());
    const turn = async (planId: string, text: string): Promise<string> => {
      planner.say(planId, { text });
      await planner.idle();
      return prompts.at(-1)!;
    };
    const named = 'This repository is in game-development mode: keep to the game planning template GC gave you earlier in this session.';
    // A fresh session gets it whole.
    expect(await turn(planGame.id, 'Start the game.')).toContain(template);
    // The same session, next turn: named, not sent again.
    const second = await turn(planGame.id, 'Add a boss.');
    expect(second).not.toContain(template);
    expect(second).toContain(named);
    // A compaction in a turn: the next turn gets it again.
    compactNext = true;
    await turn(planGame.id, 'Long talk.');
    expect(await turn(planGame.id, 'After the compaction.')).toContain(template);
    // A new session gets it again.
    session = sessionOf('margo-2');
    expect(await turn(planGame.id, 'New session.')).toContain(template);
    // Another plan in the same session starts fresh too.
    const software = await turn(planLater.id, 'An app for now.');
    expect(software).not.toContain(template);
    expect(software).not.toContain('game-development mode');
    // That plan's repository turns game-dev in the same session: sent whole once.
    gameRepos.add('later-fixture');
    expect(await turn(planLater.id, 'It is a game now.')).toContain(template);
    expect(await turn(planLater.id, 'Next.')).toContain(named);
  });
});

describe('game-dev build status board projection', () => {
  it('reads a game job task profile from its recorded event, and leaves a software plan without game fields', async () => {
    const home = tempDir();
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester', `
managed_repos = ["pantry"]
[game_dev]
repos = ["pantry"]
`);
    const fixture = await handoffFixture({ gameDev: { repos: ['pantry'], profileChoices: heistProfileChoices(config) } });
    const planId = fixture.agreedPlan('pantry', gameBuildDocument('engineer') as unknown as Record<string, unknown>);
    expect((await fixture.approve(planId, ['shared-list'])).status).toBe(200);
    const entry = entriesByHeist(fixture).get('shared-list')!;
    fixture.ledger.addJob({ id: 'job-game-status', repo: 'pantry', title: 'Shared list', briefing: entry.briefing });
    fixture.ledger.appendCustomEvent({
      kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-game-status',
      payload: taskProfileEventPayload({ profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' }),
    });
    fixture.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = ? WHERE id = ?").run('job-game-status', entry.id);
    const reader = createBuildStatusReader({
      ledger: fixture.ledger,
      repoPath: () => fixture.repoPath,
      isGameRepo: (repo) => repo === 'pantry',
    });
    const plan = { id: planId, name: 'Pantry Pal', repo: 'pantry', blueprintRevision: 1 };
    const gameEvents = vi.spyOn(fixture.ledger, 'latestJobEventsOfKind');
    const sql = spyOnSql();
    let gameJob: ReturnType<typeof reader.board>['jobs'] extends ReadonlyMap<string, infer J> ? J | undefined : never;
    try {
      reader.board([plan]);
      sql.clear();
      gameJob = reader.board([plan]).jobs.get('job-game-status');
      // The game board adds exactly one batched latest-task-profile read.
      expect(sql.statements.filter((statement) => statement.sql.includes('SELECT e.* FROM events e JOIN')).length).toBe(1);
    } finally {
      sql.restore();
    }
    expect(gameEvents).toHaveBeenCalledTimes(2);
    expect(gameEvents).toHaveBeenLastCalledWith(JOB_TASK_PROFILE_EVENT, ['job-game-status']);
    expect(gameJob).toMatchObject({
      gameDev: true, profile: 'engineer',
      taskProfile: { profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' },
    });

    const software = await handoffFixture();
    const softwarePlan = software.agreedPlan();
    expect((await software.approve(softwarePlan, ['shared-list'])).status).toBe(200);
    const softwareEntry = entriesByHeist(software).get('shared-list')!;
    software.ledger.addJob({ id: 'job-software-status', repo: 'pantry', title: 'Shared list', briefing: softwareEntry.briefing });
    software.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = ? WHERE id = ?").run('job-software-status', softwareEntry.id);
    const softwareReader = createBuildStatusReader({ ledger: software.ledger, repoPath: () => software.repoPath });
    const softwareEvents = vi.spyOn(software.ledger, 'latestJobEventsOfKind');
    const softwareJob = softwareReader.board([{ id: softwarePlan, name: 'Pantry Pal', repo: 'pantry', blueprintRevision: 1 }]).jobs.get('job-software-status');
    expect(softwareEvents).not.toHaveBeenCalled();
    expect(softwareJob?.gameDev).toBeUndefined();
    expect(softwareJob?.profile).toBeUndefined();
    expect(softwareJob?.taskProfile).toBeUndefined();
  });
});
