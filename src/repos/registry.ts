import { createLiveManagedRepoIntakeResolver, displayManagedRepoName, managedRepoNameError, managedRepoPathByName } from './managed-names.js';

/** A name the registry refuses: not a valid managed repository name. */
export class ManagedRepoRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManagedRepoRegistryError';
  }
}

/**
 * The managed repositories of the running process (#693 phase 3,
 * docs/PLAN-ROOM.md, "A plan without a repository"): the names
 * `managed_repos` listed when GC started, and any GC added since, when it
 * created a repository for a plan the owner approved. Readers ask on every
 * use, so an added repository is managed at once, without a restart.
 *
 * Names are only ever added: config.toml is where one is removed, and a
 * restart applies that. Each list handed out is frozen; adding makes a new
 * one, so a reader holding the old list is never changed under it.
 */
export class ManagedRepoRegistry {
  #names: readonly string[];

  constructor(names: readonly string[]) {
    names.forEach((name) => assertName(name));
    if (new Set(names).size !== names.length) throw new ManagedRepoRegistryError('managed repository names must not repeat');
    this.#names = Object.freeze([...names]);
  }

  /** The names now, in config order, added ones last. */
  names(): readonly string[] {
    return this.#names;
  }

  has(name: string): boolean {
    return this.#names.includes(name);
  }

  /** Add a name; false when it is managed already. */
  add(name: string): boolean {
    assertName(name);
    if (this.has(name)) return false;
    this.#names = Object.freeze([...this.#names, name]);
    return true;
  }
}

/**
 * The managed names as every part of the running service reads them
 * (#693): one registry, so a repository GC adds for a plan while it runs is
 * managed at once, everywhere. src/main.ts hands these out and reads
 * config.toml's list only to start the registry.
 */
export interface LiveManagedRepos {
  /** The names now, the ones GC added while it runs included. */
  readonly names: () => readonly string[];
  readonly has: (name: string) => boolean;
  /** Manage a repository GC created, without a restart. */
  readonly add: (name: string) => void;
  /** Intake's guard over the same names. */
  readonly intake: (requestedPath: string) => readonly string[];
  /** A managed repository's checkout, or null. */
  readonly repoPath: (name: string) => string | null;
}

export function liveManagedRepos(workspaceRoot: string, registry: ManagedRepoRegistry): LiveManagedRepos {
  return {
    names: () => registry.names(),
    has: (name) => registry.has(name),
    add: (name) => { registry.add(name); },
    intake: createLiveManagedRepoIntakeResolver(workspaceRoot, registry),
    repoPath: (name) => managedRepoPathByName(workspaceRoot, registry.names(), name),
  };
}

function assertName(name: string): void {
  const problem = managedRepoNameError(name);
  if (problem !== null) throw new ManagedRepoRegistryError(`managed repository name ${JSON.stringify(displayManagedRepoName(name))} ${problem}`);
}
