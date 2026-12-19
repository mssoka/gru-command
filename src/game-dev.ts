import {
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
  config: Pick<GruCommandConfig, 'profiles' | 'runtimes' | 'models' | 'thinking'>,
  profileName: string,
  role: Role = 'minion',
): ResolvedTaskProfile {
  const profile = profileOf(config, profileName);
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

/** The heist profiles a game plan can choose, with their resolved runtime and
 * model for the plan page. */
export function heistProfileChoices(
  config: Pick<GruCommandConfig, 'profiles' | 'runtimes' | 'models' | 'thinking'>,
): readonly TaskProfileChoice[] {
  return BUILD_HEIST_PROFILES.map((name) => resolveTaskProfile(config, name, 'minion'));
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

/** Spawn options carrying the job's recorded task profile. A plan briefing
 * with a profile but no recorded resolution fails loud naming the profile;
 * any briefing without one returns nothing and costs no ledger read. */
export function taskProfileSpawnOptions(
  ledger: ProfileEventLedger,
  jobId: string,
  briefingOrContract: string | null | undefined,
): TaskProfileSpawnOptions {
  const requested = profileFromBriefing(briefingOrContract);
  if (requested === null) return {};
  const assignment = persistedTaskProfile(ledger, jobId);
  if (assignment === null) {
    throw new TaskProfileError(
      `job "${jobId}" carries task profile "${requested}" but has no recorded task-profile assignment; re-dispatch the job so the profile is resolved again`,
      requested,
    );
  }
  if (assignment.profile !== requested) {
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
