import type { PlanNewRepositoryJson, PlanRepoCheckJson, PlanRepoOwnerJson, PlanRepoStep } from './plan-client.js';

/**
 * A plan without a repository (#693 phase 3, docs/PLAN-ROOM.md, "A plan
 * without a repository"): what the Plan page says about the repository GC
 * creates when the owner approves. GC's own words come from its routes; the
 * page adds only what it is doing meanwhile.
 */

/** The steps GC takes, in order, as the page shows them while it works,
 * in the owner's words (src/plans/new-repo.ts, NEW_REPO_STEPS). */
export const NEW_REPO_STEP_WORDS: readonly { readonly step: PlanRepoStep; readonly words: (where: string) => string }[] = [
  { step: 'check', words: () => 'Checking the name is still free' },
  { step: 'folder', words: () => 'Making its folder' },
  { step: 'commit', words: () => 'Writing its first page' },
  { step: 'remote', words: (where) => `Putting it on ${where}` },
  { step: 'private', words: (where) => `Checking ${where} keeps it private` },
  { step: 'push', words: (where) => `Sending its first page to ${where}` },
  { step: 'config', words: () => "Adding it to GC's settings" },
  { step: 'manage', words: () => 'Handing the heists over' },
];

/** A host as the owner knows it: GitHub, GitLab, or a self-hosted host's
 * name, as GC's own words name it. */
export function hostName(host: string): string {
  return host === 'github.com' ? 'GitHub' : host === 'gitlab.com' ? 'GitLab' : host;
}

export type StepState = 'done' | 'now' | 'next';

/** Each step with where GC is: the ones before the step it is on done, that
 * one now, the rest next. */
export function stepStates(step: PlanRepoStep, host: string): readonly { readonly step: PlanRepoStep; readonly words: string; readonly state: StepState }[] {
  const at = NEW_REPO_STEP_WORDS.findIndex((entry) => entry.step === step);
  return NEW_REPO_STEP_WORDS.map((entry, index) => ({ step: entry.step, words: entry.words(hostName(host)), state: index < at ? 'done' : index === at ? 'now' : 'next' }));
}

/** What the name field knows: nothing checked yet, a check under way, GC's
 * answer, or no answer at all. */
export type NameCheck =
  | { readonly kind: 'checking'; readonly name: string }
  | { readonly kind: 'checked'; readonly check: PlanRepoCheckJson }
  | { readonly kind: 'unchecked'; readonly name: string; readonly words: string };

/** The repository the press creates: GC's answer for the name in the field
 * now, when it says the press can create it, under the owner that answer
 * named (#805). A GC from before #805 names none: the press then sends
 * none, and GC uses the signed-in account. */
export function repoChoice(name: string, check: NameCheck): { readonly name: string; readonly host: string; readonly owner?: string } | null {
  if (check.kind !== 'checked' || !check.check.ready || check.check.name !== name || check.check.host === null) return null;
  const owner = check.check.owner ?? null;
  return owner === null ? { name, host: check.check.host } : { name, host: check.check.host, owner };
}

/** Who the repository can belong to on the host GC checked: the account
 * first, then its organisations. A GC from before #805 sends no list:
 * nothing to choose. */
export function ownersOf(check: PlanRepoCheckJson): readonly PlanRepoOwnerJson[] {
  return check.owners ?? [];
}

/** GC's note on why the list may be short; null when there is none, and
 * from a GC before #805. */
export function ownersNoteOf(check: PlanRepoCheckJson): string | null {
  return check.ownersNote ?? null;
}

/** The owner picker's label for one choice: the account says it is the
 * owner's own; an organisation is its name. */
export function ownerLabel(choice: PlanRepoOwnerJson): string {
  return choice.kind === 'account' ? `${choice.owner} (your own account)` : choice.owner;
}

/** Why Approve waits on the repository; null when it doesn't. GC's own
 * words stand under the name, so this only points there. */
export function newRepoWait(name: string, check: NameCheck, repository: Pick<PlanNewRepositoryJson, 'creating'>, approving: boolean): string | null {
  if (repository.creating !== null && !approving) return `GC is creating ${repository.creating.name} now: its build starts when it is done.`;
  if (name.trim() === '') return 'Name the new repository first.';
  if (check.kind === 'checking' || (check.kind === 'checked' && check.check.name !== name)) return 'Waiting for GC to check the name.';
  if (check.kind === 'unchecked') return 'Waiting until GC can check the name.';
  return check.check.ready ? null : 'Waiting for a name GC can use: see under the name.';
}

/** The host picker's label for one host. */
export function hostLabel(choice: PlanRepoCheckJson['hosts'][number]): string {
  const where = choice.host === 'github.com' ? 'GitHub' : choice.host === 'gitlab.com' ? 'GitLab' : choice.host;
  return choice.account === null ? `${where} (not signed in)` : `${where} as ${choice.account}`;
}
