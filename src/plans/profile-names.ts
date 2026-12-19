/**
 * Task-profile names a game-dev build plan heist may assign (#744).
 * Node-free on purpose: config, the Blueprint parser and the web typechecks
 * share these names without pulling the ledger or SQLite into the browser.
 */

/** Task profiles a game plan may assign to a build heist. */
export const BUILD_HEIST_PROFILES = ['designer', 'engineer', 'quick'] as const;
export type BuildHeistProfileName = (typeof BUILD_HEIST_PROFILES)[number];

/** The profile a game plan's heist goes with when the Blueprint names none
 * and the owner picks none on the waves (a plan begun before its
 * repository was in game mode): GC's coding profile. */
export const DEFAULT_BUILD_HEIST_PROFILE: BuildHeistProfileName = 'engineer';
