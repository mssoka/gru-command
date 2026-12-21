import {
  BUILTIN_PROFILE_ROLES,
  RUNTIME_IDS,
  resolveSpawnPolicy,
  type GameDevConfig,
  type GruCommandConfig,
  type RepoMode,
  type Role,
  type RuntimeId,
  type TaskProfile,
} from './config.js';
import { BUILD_HEIST_PROFILES, type BuildHeistProfileName } from './plans/profile-names.js';
import type { EventRecord, LedgerApi } from './ledger/api.js';
import type { NotificationCenter } from './notifications/center.js';
import { runtimeCliBinary } from './runtime/probe.js';
import type { ResolvedTaskProfile, TaskProfileChoice } from './task-profiles.js';

export type { RepoMode } from './config.js';
export type { ResolvedTaskProfile, TaskProfileChoice } from './task-profiles.js';

/** The configured game repositories as a set, cached per loaded config
 * object: board and plan reads ask this on every pass without rebuilding it
 * or touching disk. */
const gameRepoCache = new WeakMap<GameDevConfig, ReadonlySet<string>>();

function gameRepoSet(config: Pick<GruCommandConfig, 'gameDev'> | { readonly gameDev?: GameDevConfig }): ReadonlySet<string> {
  const gameDev = config.gameDev;
  if (gameDev === undefined) return new Set();
  let cached = gameRepoCache.get(gameDev);
  if (cached === undefined) {
    cached = new Set(gameDev.repos);
    gameRepoCache.set(gameDev, cached);
  }
  return cached;
}

/** A repository's explicit mode; unknown and absent names are software. */
export function repoModeOf(config: Pick<GruCommandConfig, 'gameDev'> | { readonly gameDev?: GameDevConfig }, repo: string | null | undefined): RepoMode {
  return repo !== null && repo !== undefined && gameRepoSet(config).has(repo) ? 'game' : 'software';
}

export function isGameRepo(config: Pick<GruCommandConfig, 'gameDev'> | { readonly gameDev?: GameDevConfig }, repo: string | null | undefined): boolean {
  return repoModeOf(config, repo) === 'game';
}

/**
 * #749 review: the game review's lens model proofs for one request. The
 * reviewer profile is probed once and each distinct `[game_dev]
 * lens_profiles` profile once more; a lens on the reviewer profile, or two
 * lenses sharing a profile, reuse that proof. Lenses come sorted by id; a
 * lens the build's pack does not name refuses loud.
 */
export async function proveGameLensModels<P extends { readonly profile: string }>(
  prepare: (profile: string) => Promise<P>,
  fullLenses: readonly string[],
  lensProfiles: Readonly<Record<string, string>>,
): Promise<{ readonly defaultProof: P; readonly proofs: readonly ({ readonly lens: string | null } & P)[] }> {
  const defaultProof = await prepare('reviewer');
  const byProfile = new Map<string, P>([['reviewer', defaultProof]]);
  const proofs: ({ readonly lens: string | null } & P)[] = [{ lens: null, ...defaultProof }];
  for (const [lens, profile] of Object.entries(lensProfiles).sort(([left], [right]) => left.localeCompare(right))) {
    if (!fullLenses.includes(lens)) {
      throw new Error(`[game_dev] lens_profiles names lens "${lens}", which is not in this build's game review lens pack (${fullLenses.join(', ')})`);
    }
    let proof = byProfile.get(profile);
    if (proof === undefined) {
      proof = await prepare(profile);
      byProfile.set(profile, proof);
    }
    proofs.push({ lens, ...proof });
  }
  return { defaultProof, proofs };
}

/** A task profile cannot be resolved or spawned; always names the profile. */
export class TaskProfileError extends Error {
  constructor(message: string, readonly profile: string | null = null, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TaskProfileError';
  }
}

/** A profile a game-repository dispatch can name, as it resolves now. */
export interface NameableTaskProfile {
  readonly profile: string;
  readonly runtime: RuntimeId;
  readonly model: string;
}

/** #799: a game-repository dispatch that names no task profile and gets none
 * from the rules (`unnamedGameProfile`): refused, with every profile it can
 * name and what each runs on, so the caller can dispatch again with one. */
export class TaskProfileMissingError extends TaskProfileError {
  constructor(message: string, readonly profiles: readonly NameableTaskProfile[]) {
    super(message, null);
    this.name = 'TaskProfileMissingError';
  }
}

function profileOf(config: Pick<GruCommandConfig, 'profiles'>, profileName: string): TaskProfile {
  if (!Object.hasOwn(config.profiles, profileName)) {
    const known = Object.keys(config.profiles).sort().join(', ');
    throw new TaskProfileError(
      `unknown task profile "${profileName}" (configured profiles: ${known}); add [game_dev.profiles.${profileName}] with runtime and model to config.toml`,
      profileName,
    );
  }
  const profile = config.profiles[profileName] as unknown;
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile) ||
      typeof (profile as Partial<TaskProfile>).runtime !== 'string' ||
      !(RUNTIME_IDS as readonly string[]).includes((profile as Partial<TaskProfile>).runtime as string) ||
      typeof (profile as Partial<TaskProfile>).model !== 'string' ||
      (profile as Partial<TaskProfile>).model!.trim() === '' ||
      ((profile as Partial<TaskProfile>).thinkingLevel !== undefined && typeof (profile as Partial<TaskProfile>).thinkingLevel !== 'string')) {
    throw new TaskProfileError(
      `task profile "${profileName}" is malformed; set [game_dev.profiles.${profileName}] with runtime ${RUNTIME_IDS.map((id) => `"${id}"`).join(' or ')} and a non-empty model`,
      profileName,
    );
  }
  return profile as TaskProfile;
}

/** Resolve one profile against config once: its runtime, model reference
 * and thinking level. A profile field of "default" inherits the role/runtime
 * default exactly like an omitted profile field. */
export function resolveTaskProfile(
  config: Pick<GruCommandConfig, 'gameDev' | 'profiles' | 'runtimes' | 'models' | 'thinking'>,
  profileName: string,
  role: Role = 'minion',
): ResolvedTaskProfile {
  const profile = profileOf(config, profileName);
  // A built-in the owner has not set follows its role off claude-code: the
  // role's own runtime, model and thinking, as the role runs today.
  const follows = roleFollowedBy(config, profileName);
  if (follows !== null) {
    const policy = resolveSpawnPolicy(config as GruCommandConfig, follows.runtime, follows.role);
    return { profile: profileName, runtime: follows.runtime, model: policy.model, thinkingLevel: policy.thinkingLevel };
  }
  const overrides: { model?: string; thinkingLevel?: string } = {};
  if (profile.model !== '' && profile.model !== 'default') overrides.model = profile.model;
  if (profile.thinkingLevel !== undefined && profile.thinkingLevel !== '' && profile.thinkingLevel !== 'default') {
    overrides.thinkingLevel = profile.thinkingLevel;
  }
  const policy = resolveSpawnPolicy(config as GruCommandConfig, profile.runtime, role, overrides);
  return {
    profile: profileName,
    runtime: profile.runtime,
    model: policy.model,
    thinkingLevel: policy.thinkingLevel,
  };
}

/** Every task profile a dispatch can name (built-in and configured), sorted,
 * each with the runtime and model it resolves to for a minion. */
export function nameableTaskProfiles(
  config: Pick<GruCommandConfig, 'gameDev' | 'profiles' | 'runtimes' | 'models' | 'thinking'>,
): readonly NameableTaskProfile[] {
  return Object.keys(config.profiles).sort().map((name) => {
    const resolved = resolveTaskProfile(config, name, 'minion');
    return { profile: resolved.profile, runtime: resolved.runtime, model: resolved.model };
  });
}

/** #799: the profile a dispatch names — its request's `profile`, else its
 * briefing's `heist.profile`; null when neither names one. Both naming
 * different profiles is refused before any effect. */
export function namedDispatchProfile(jobId: string, requestProfile: string | null | undefined, briefing: string | null | undefined): string | null {
  const fromBriefing = profileFromBriefing(briefing);
  if (requestProfile !== null && requestProfile !== undefined && fromBriefing !== null && requestProfile !== fromBriefing) {
    throw new TaskProfileError(
      `job "${jobId}" names task profile "${requestProfile}", but its briefing carries "${fromBriefing}"; name one profile (or leave "profile" out to use the briefing's)`,
      requestProfile,
    );
  }
  return requestProfile ?? fromBriefing;
}

/** A named task profile on a repository that is not in game mode. */
export function profileOutsideGameRepoError(jobId: string, repo: string, profile: string): TaskProfileError {
  return new TaskProfileError(
    `job "${jobId}" carries task profile "${profile}", but repository "${repo}" is not in game_dev.repos; task profiles are only for game-dev repositories`,
    profile,
  );
}

/** The profile a game job's review child and a Nefario lens job run on (#799 ruling 2). */
export const REVIEWER_PROFILE = 'reviewer';

/** Where an unnamed game-repository dispatch's profile comes from: a profile
 * to resolve from config now, or the parent's recorded assignment as is. */
export type UnnamedGameProfile =
  | { readonly source: 'review-child' | 'fallback'; readonly profile: string }
  | { readonly source: 'parent'; readonly parentJobId: string; readonly assignment: ResolvedTaskProfile }
  /** A pipeline entry accepted when no profile was required of it: it runs
   * as accepted, on role config, with no assignment. */
  | { readonly source: 'accepted-before' };

/**
 * #799 owner rulings (2026-12-21): what a dispatch to a game repository runs
 * on when neither its request nor its briefing names a profile. The one place
 * this rule lives. In order:
 *
 * 1. a child with deliverable `review` runs on `reviewer`, whatever its
 *    parent runs on;
 * 2. any other child copies its parent's recorded assignment exactly;
 * 3. an internal dispatcher's fallback profile;
 * 4. a pipeline entry accepted before profiles were required of it (before
 *    #799, or before its repository joined `[game_dev] repos`; the enqueue
 *    door refuses any newer one) runs as accepted, on role config;
 * 5. otherwise refused (`TaskProfileMissingError`), listing every profile the
 *    caller can name. There is no default: the caller picks.
 */
export function unnamedGameProfile(input: {
  readonly jobId: string;
  readonly repo: string;
  readonly deliverable: string | undefined;
  readonly parentJobId: string | undefined;
  /** The parent's recorded assignment (read only for a non-review child). */
  readonly parentAssignment: (parentJobId: string) => ResolvedTaskProfile | null;
  readonly fallbackProfile: string | undefined;
  /** Pipeline admission of an entry that names no profile anywhere. */
  readonly acceptedWithoutProfile?: boolean;
  readonly nameable: () => readonly NameableTaskProfile[];
}): UnnamedGameProfile {
  if (input.parentJobId !== undefined) {
    if (input.deliverable === 'review') return { source: 'review-child', profile: REVIEWER_PROFILE };
    const assignment = input.parentAssignment(input.parentJobId);
    if (assignment !== null) return { source: 'parent', parentJobId: input.parentJobId, assignment };
  }
  if (input.fallbackProfile !== undefined) return { source: 'fallback', profile: input.fallbackProfile };
  if (input.acceptedWithoutProfile === true) return { source: 'accepted-before' };
  const profiles = input.nameable();
  const choices = profiles.length === 0
    ? 'this service resolves no task profiles'
    : `name one of ${profiles.map((choice) => `${choice.profile} (${choice.runtime}, model ${choice.model})`).join(', ')}`;
  throw new TaskProfileMissingError(
    `job "${input.jobId}" goes to game-dev repository "${input.repo}" but names no task profile, and a game minion never runs on the role default; dispatch it again with "profile": ${choices}`,
    profiles,
  );
}

/** Whether the owner set `profileName` under `[game_dev.profiles.<name>]`. */
export function isConfiguredProfile(config: Pick<GruCommandConfig, 'gameDev'>, profileName: string): boolean {
  return config.gameDev.configuredProfiles?.includes(profileName) === true;
}

/** The role a built-in profile the owner has not set follows, when that
 * role runs on a runtime other than claude-code (the built-in values are
 * claude-code models); null when the built-in applies or the owner set it. */
function roleFollowedBy(config: Pick<GruCommandConfig, 'gameDev' | 'runtimes'>, profileName: string): { readonly role: Role; readonly runtime: RuntimeId } | null {
  if (!Object.hasOwn(BUILTIN_PROFILE_ROLES, profileName) || isConfiguredProfile(config, profileName)) return null;
  const role = BUILTIN_PROFILE_ROLES[profileName]!;
  const runtime = config.runtimes.roles[role] ?? config.runtimes.default;
  return runtime === 'claude-code' ? null : { role, runtime };
}

/** The heist profiles a game plan can choose, with their resolved runtime and
 * model for the plan page. */
export function heistProfileChoices(
  config: Pick<GruCommandConfig, 'gameDev' | 'profiles' | 'runtimes' | 'models' | 'thinking'>,
  installed: (runtime: RuntimeId) => boolean = () => true,
): readonly TaskProfileChoice[] {
  // Only a profile the owner set can name a runtime the roles do not use.
  return BUILD_HEIST_PROFILES.map((name) => {
    const resolved = resolveTaskProfile(config, name, 'minion');
    return !isConfiguredProfile(config, name) || installed(resolved.runtime) ? resolved : { ...resolved, installed: false as const };
  });
}

/**
 * The service's one game-repository lookup: a repository in `[game_dev]
 * repos`, or one GC created for a plan the owner marked a game (the plan's
 * own flag, carried by the plan's repository link until config lists it).
 * Read from the ledger once, then kept by the `plan.repo-created` event;
 * a software repository costs no query.
 */
export function gameRepoLookup(
  config: Pick<GruCommandConfig, 'gameDev'>,
  ledger: Pick<LedgerApi, 'gamePlanRepos'>,
  bus: { subscribe(listener: (event: { readonly kind: string }) => void): () => void },
): (repo: string | null | undefined) => boolean {
  let planRepos = new Set(ledger.gamePlanRepos());
  bus.subscribe((event) => {
    if (event.kind === 'plan.repo-created') planRepos = new Set(ledger.gamePlanRepos());
  });
  return (repo) => repo !== null && repo !== undefined && (isGameRepo(config, repo) || planRepos.has(repo));
}

/** The owner notice for task profiles whose runtime CLI is not installed. */
export const GAME_DEV_RUNTIME_MISSING_KIND = 'game-dev.runtime-missing';

/** A runtime some task profiles name whose CLI is not on PATH. */
export interface MissingProfileRuntime {
  readonly runtime: RuntimeId;
  readonly binary: string;
  /** The profiles that name it, sorted. */
  readonly profiles: readonly string[];
}

/**
 * The startup check when any repository is in game mode: each configured
 * task profile's runtime CLI is looked up once. A missing one is a warning,
 * never a refusal: an owner-facing notice (one row, reused across restarts,
 * cleared at the first start that finds every CLI) and a log line, while
 * the service and every other profile keep working. A job given that
 * profile still fails loud at spawn, naming it. Returns what is missing.
 */
export function reportGameDevRuntimes(input: {
  readonly config: Pick<GruCommandConfig, 'gameDev' | 'profiles'>;
  readonly installed: (runtime: RuntimeId) => boolean;
  readonly notifications: Pick<NotificationCenter, 'postIncident' | 'resolveExactKind'>;
  readonly log: (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}): readonly MissingProfileRuntime[] {
  const byRuntime = new Map<RuntimeId, string[]>();
  if (input.config.gameDev.repos.length > 0) {
    // A profile the owner has not set runs on its role's runtime (or is a
    // claude-code built-in for a claude-code role): only set ones can name
    // a runtime the roles do not use.
    for (const name of input.config.gameDev.configuredProfiles ?? []) {
      const runtime = input.config.profiles[name]!.runtime;
      byRuntime.set(runtime, [...(byRuntime.get(runtime) ?? []), name]);
    }
  }
  const missing: MissingProfileRuntime[] = [];
  for (const [runtime, profiles] of byRuntime) {
    if (!input.installed(runtime)) missing.push({ runtime, binary: runtimeCliBinary(runtime), profiles });
  }
  if (missing.length === 0) {
    input.notifications.resolveExactKind(GAME_DEV_RUNTIME_MISSING_KIND, 'service-boot');
    return missing;
  }
  for (const gap of missing) {
    input.log('warn', 'game-dev task profile runtime not installed', { runtime: gap.runtime, binary: gap.binary, profiles: gap.profiles });
  }
  const lines = missing.map((gap) => `Task profiles ${gap.profiles.join(', ')} use ${gap.runtime}, but its CLI \`${gap.binary}\` was not found on PATH.`);
  input.notifications.postIncident({
    kind: GAME_DEV_RUNTIME_MISSING_KIND,
    routing: 'needs-owner',
    severity: 'error',
    title: 'A game task profile names a runtime that is not installed',
    detail: `${lines.join('\n')}\n\nA heist given one of these profiles fails when its minion starts. ` +
      'Install the CLI and restart the service, or point the profile at an installed runtime under [game_dev.profiles.<name>] in config.toml. ' +
      'The waves mark these profiles "not installed". Everything else keeps working.',
    dedupe: 'active',
  });
  return missing;
}

export function isHeistProfileName(value: unknown): value is BuildHeistProfileName {
  return typeof value === 'string' && (BUILD_HEIST_PROFILES as readonly string[]).includes(value);
}

/** A plan heist briefing carries its chosen profile under `heist.profile`;
 * any other briefing has none. Non-JSON briefings are ignored, not errors. */
export function profileFromBriefing(briefing: string | null | undefined): string | null {
  if (briefing === null || briefing === undefined || briefing.trim() === '') return null;
  // Most software briefings carry no profile; skip parsing them entirely.
  if (!briefing.includes('"profile"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(briefing) as unknown;
  } catch {
    // Effective contracts and fresh re-brief prompts append their additions
    // after the canonical one-line briefing; its own JSON is still first.
    const firstLine = briefing.split('\n', 1)[0] ?? '';
    try {
      parsed = JSON.parse(firstLine) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const heist = (parsed as { readonly heist?: unknown }).heist;
  if (typeof heist !== 'object' || heist === null || Array.isArray(heist)) return null;
  const profile = (heist as { readonly profile?: unknown }).profile;
  return typeof profile === 'string' && profile.trim() !== '' ? profile : null;
}

export const JOB_TASK_PROFILE_EVENT = 'job.task-profile';

export interface TaskProfileEventPayload {
  readonly profile: string;
  readonly runtime: RuntimeId;
  readonly model: string;
  readonly thinking_level: string;
}

export function taskProfileEventPayload(assignment: ResolvedTaskProfile): TaskProfileEventPayload {
  return {
    profile: assignment.profile,
    runtime: assignment.runtime,
    model: assignment.model,
    thinking_level: assignment.thinkingLevel,
  };
}

function isRuntimeId(value: unknown): value is RuntimeId {
  return typeof value === 'string' && (RUNTIME_IDS as readonly string[]).includes(value);
}

/** Parse a recorded `job.task-profile` event strictly; malformed evidence
 * fails loud instead of silently changing a job's runtime or model. */
export function parseTaskProfileEvent(payload: unknown, jobId: string): ResolvedTaskProfile {
  const raw = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
  if (raw === null) throw new TaskProfileError(`job "${jobId}" has a malformed task-profile record`);
  const profile = raw['profile'];
  const runtime = raw['runtime'];
  const model = raw['model'];
  const thinkingLevel = raw['thinking_level'];
  if (typeof profile !== 'string' || profile.trim() === '' || !isRuntimeId(runtime) ||
      typeof model !== 'string' || model.trim() === '' ||
      typeof thinkingLevel !== 'string' || thinkingLevel.trim() === '') {
    throw new TaskProfileError(`job "${jobId}" has a malformed task-profile record; re-dispatch the job`, typeof profile === 'string' ? profile : null);
  }
  return { profile, runtime, model, thinkingLevel };
}

type ProfileEventLedger = Pick<LedgerApi, 'latestJobEvent'>;

/** The task profile resolved for a job, from its recorded event (null when
 * the job was never handed a profile). One indexed read, called only for
 * profile jobs. */
export function persistedTaskProfile(ledger: ProfileEventLedger, jobId: string): ResolvedTaskProfile | null {
  const event: EventRecord | null = ledger.latestJobEvent(jobId, JOB_TASK_PROFILE_EVENT);
  return event === null ? null : parseTaskProfileEvent(event.payload, jobId);
}

export interface TaskProfileSpawnOptions {
  readonly runtimeId?: RuntimeId;
  readonly model?: string;
  readonly thinkingLevel?: string;
  readonly taskProfile?: string;
}

/** A supervisor restart's task-profile spawn options for a job (#799): the
 * job's recorded assignment, as a fix directive or directive progress
 * respawns it (`taskProfileSpawnOptions`), whether or not its repository is
 * still a game repository: the record is the authority. A job with no
 * record (software, or a game job dispatched before profiles were required)
 * stays on role config. One indexed event read per restart. */
export function restartTaskProfileSpawnOptions(
  ledger: ProfileEventLedger & Pick<LedgerApi, 'getJobWithBriefing'>,
  jobId: string,
): TaskProfileSpawnOptions {
  const job = ledger.getJobWithBriefing(jobId);
  return job === null ? {} : taskProfileSpawnOptions(ledger, jobId, job.briefing);
}

/** Spawn options carrying the job's recorded task profile. The recorded
 * assignment is the authority (#799: a profile named on the request, by a
 * review child or inherited from a parent is in no briefing): a job with one
 * respawns on it. A briefing naming another profile than the record, or a
 * profile with no record, fails loud naming it; a job with neither (software,
 * or dispatched before game profiles were required) gets nothing. One
 * indexed event read. */
export function taskProfileSpawnOptions(
  ledger: ProfileEventLedger,
  jobId: string,
  briefingOrContract: string | null | undefined,
): TaskProfileSpawnOptions {
  const requested = profileFromBriefing(briefingOrContract);
  const assignment = persistedTaskProfile(ledger, jobId);
  if (assignment === null) {
    if (requested === null) return {};
    throw new TaskProfileError(
      `job "${jobId}" carries task profile "${requested}" but has no recorded task-profile assignment; re-dispatch the job so the profile is resolved again`,
      requested,
    );
  }
  if (requested !== null && assignment.profile !== requested) {
    throw new TaskProfileError(
      `job "${jobId}" carries task profile "${requested}" but its recorded assignment is "${assignment.profile}"; re-dispatch the job instead of changing profiles in place`,
      requested,
    );
  }
  return {
    runtimeId: assignment.runtime,
    model: assignment.model,
    thinkingLevel: assignment.thinkingLevel,
    taskProfile: assignment.profile,
  };
}
