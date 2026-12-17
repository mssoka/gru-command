/**
 * Task-profile names a game-dev build plan heist may assign (#744).
 * Node-free on purpose: config, the Blueprint parser and the web typechecks
 * share these names without pulling the ledger or node:sqlite into the browser.
 */

/** Task profiles a game plan may assign to a build heist. */
export const BUILD_HEIST_PROFILES = ['designer', 'engineer', 'quick'] as const;
export type BuildHeistProfileName = (typeof BUILD_HEIST_PROFILES)[number];
