import { loadConfig, type ConfiguredEnvironment, type GruCommandConfig } from './config.js';

/**
 * `[env]` at service boot (#494). The environment the service manager (or
 * whoever started the process) hands over wins for every name it sets, an
 * explicitly empty value included; `[env]` fills only the names it leaves
 * unset. Values are read once per boot — an edit applies on the next start.
 */

/** Whether `env` sets `name`: an own property (`toString` and friends are
 * names like any other) holding a value, an empty one included. */
function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  return Object.hasOwn(env, name) && env[name] !== undefined;
}

/** Names never left in the ambient environment the processes the service
 * starts inherit. The Break Room's GIPHY beta key reaches paired browsers
 * through the board snapshot (GIPHY requires a client-side call); agents,
 * hooks and test runs have no use for it, and a minion that prints its
 * environment would put it in a transcript. The two provider keys were Jev's
 * (removed 2026-12-19): they stay out of every child's environment, as they
 * always were. */
export const SERVICE_ONLY_ENV_VARS: readonly string[] = ['GIPHY_API_KEY', 'OPENROUTER_API_KEY', 'TYPESAFE_API_KEY'];

/** `inherited` plus every `[env]` name it leaves unset, as a new object. */
export function withConfiguredEnvironment(
  configured: ConfiguredEnvironment,
  inherited: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const supplied = configured.entries().filter(([name]) => !isSet(inherited, name));
  return { ...inherited, ...Object.fromEntries(supplied) };
}

export interface ServiceEnvironment {
  readonly config: GruCommandConfig;
  /** `[env]` names this boot supplied. */
  readonly supplied: readonly string[];
  /** `[env]` names the inherited environment already set; its values stand. */
  readonly inherited: readonly string[];
  /** The Break Room's GIPHY beta key (`GIPHY_API_KEY`, inherited first,
   * then `[env]`), trimmed; null when unset or blank. Service-only. */
  readonly giphyApiKey: string | null;
}

/**
 * The service's environment step, run before anything can spawn: take a
 * snapshot of `ambient` and remove the service-only names
 * (`SERVICE_ONLY_ENV_VARS`) from it, select and load the instance config
 * from what was inherited (so `[env]` can never relocate it), then supply
 * `[env]`. A service-only name is read into the result from the snapshot or
 * `[env]` and never joins `ambient`; every other name `[env]` supplies joins
 * `ambient`, which the processes the service starts inherit. Throws
 * ConfigError.
 */
export function bootServiceEnvironment(
  ambient: NodeJS.ProcessEnv = process.env,
  home?: string,
): ServiceEnvironment {
  const inheritedEnv = { ...ambient };
  for (const name of SERVICE_ONLY_ENV_VARS) delete ambient[name];
  const config = loadConfig(ambient, home);
  const supplied = config.env.entries().filter(([name]) => !isSet(inheritedEnv, name));
  for (const [name, value] of supplied) {
    if (!SERVICE_ONLY_ENV_VARS.includes(name)) ambient[name] = value;
  }
  const serviceEnvironment = withConfiguredEnvironment(config.env, inheritedEnv);
  return {
    config,
    supplied: supplied.map(([name]) => name),
    inherited: config.env.names.filter((name) => isSet(inheritedEnv, name)),
    giphyApiKey: (serviceEnvironment['GIPHY_API_KEY'] ?? '').trim() || null,
  };
}
