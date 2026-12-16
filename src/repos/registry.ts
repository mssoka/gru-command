import { displayManagedRepoName, managedRepoNameError } from './managed-names.js';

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

function assertName(name: string): void {
  const problem = managedRepoNameError(name);
  if (problem !== null) throw new ManagedRepoRegistryError(`managed repository name ${JSON.stringify(displayManagedRepoName(name))} ${problem}`);
}
